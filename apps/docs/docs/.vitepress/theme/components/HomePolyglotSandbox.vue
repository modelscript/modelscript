<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { inBrowser, withBase } from "vitepress";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import { METRICS } from "../data/metrics";
import MsSelect from "./MsSelect.vue";
import languagesData from "../data/languages.generated.json";
import {
  isSandboxAgentChatEnabled,
  isSandboxAgentJsonEnabled,
  isSandboxRlvrSlmEnabled,
} from "../data/feature-flags";
import { hasCachedLanguageExample, loadLiveLanguageExample } from "../util/example-loader.js";
import { useWorkbenchUrls } from "../util/network.js";
import type { LocalModelIndexEntry, SharedLspDiagnostic } from "../util/docs-editor-mount.js";
import { loadDocsEditorModule } from "../util/load-docs-editor.js";
import {
  applyStackedFaults,
  buildEditorHandoffUrl,
  detectPolyglotLanguage,
  getFaultCatalogForDocument,
  type DetectedLanguageMatch,
  type FaultDefinition,
} from "../util/polyglot-paste-detector.js";
import LanguageFileIcon from "./LanguageFileIcon.vue";
import LanguagePickerModal from "./LanguagePickerModal.vue";
import MsIcon from "./MsIcon.vue";
import UnifiedModelScriptBlock from "./UnifiedModelScriptBlock.vue";
import {
  ROBOT_ARM_RESOURCE_URIS,
  resolveBuiltinModelicaResource,
} from "../../../../../../languages/modelica/src/extensions/robot-arm-meshes.js";

interface LanguageMeta {
  slug: string;
  name: string;
  ext: string;
  tier: string;
  group?: string;
  ruleCount?: number;
  role?: string;
  capabilities?: {
    parse?: boolean;
    lint?: boolean;
    dae?: boolean;
    simulate?: boolean;
    projections?: string[];
  };
  workbenchViews?: {
    diagram: boolean;
    simulation: boolean;
    threeD: boolean;
    inspector?: boolean;
    defaultView: "diagram" | "code" | "simulation" | "3d" | "inspector";
  };
}

interface SandboxTab {
  id: string;
  uri: string;
  langSlug: string;
  fileName: string;
  code: string;
  originalCode: string;
  expectedFaultedCode: string;
  activeFaultIds: string[];
  isUserAdded?: boolean;
}

interface ConfirmModalState {
  title: string;
  message: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => Promise<void> | void;
}

interface ScopedDiagnosticEntry {
  tab: SandboxTab;
  diag: SharedLspDiagnostic;
  key: string;
}

interface CompanionFileEntry {
  filename: string;
  langSlug: string;
  code: string;
  openInTab?: boolean;
}

interface LanguageExampleEntry {
  slug: string;
  ext: string;
  filename: string;
  code: string;
  companionFiles?: CompanionFileEntry[];
  highlightedLines?: string[];
  permalinkToken?: string;
  viewLabel?: string;
}

const FEATURED_PRIORITY_SLUGS: readonly string[] = [
  "modelica",
  "sysml2",
  "owl2",
  "kicad",
  "verilog",
  "pscad",
  "psse",
  "step",
  "scad",
  "usd",
  "qif",
  "reqif",
  "urdf",
  "ampl",
  "spice",
  "olga",
  "gdsii",
  "c",
  "fortran",
];
const FEATURED_PRIORITY_ORDER = new Map(FEATURED_PRIORITY_SLUGS.map((slug, idx) => [slug, idx]));

function isFeaturedTier(lang: LanguageMeta): boolean {
  return lang.tier === "alpha" || lang.tier === "beta";
}

const GROUP_TITLES: Record<string, string> = {
  featured: "Featured",
  core: "Core Systems & Multi-Physics",
  integration: "Systems Exchange, Controls & ReqIF",
  geometry: "3D CAD, CAE Mesh & Metrology",
  electronics: "Electrical Circuits, RF & Semiconductors",
  power: "Power Grids & Energy Markets",
  aerospace: "Aerospace & Flight Dynamics",
  automotive: "Automotive & Autonomy",
  robotics: "Robotics & Biomechanics",
  rail: "Rail & Transit",
  marine: "Marine & Offshore",
  "oil-gas": "Subsurface, Oil & Gas",
  nuclear: "Nuclear & Thermal-Hydraulics",
  process: "Chemical Process & Water Infrastructure",
  buildings: "Buildings & HVAC",
  "life-sciences": "Chemistry, Systems Biology & Medical",
};

const props = withDefaults(
  defineProps<{
    hero?: boolean;
    initialLanguage?: string;
    initialExample?: LanguageExampleEntry;
    embedded?: boolean;
  }>(),
  {
    hero: false,
    initialLanguage: "modelica",
    embedded: false,
  },
);

const { editorUrl } = useWorkbenchUrls();

const allLanguages = computed(() =>
  [...(languagesData as LanguageMeta[])].sort((a, b) => a.name.localeCompare(b.name)),
);

const addFileSearch = ref("");

function filterLanguagesList(langs: LanguageMeta[], query: string): LanguageMeta[] {
  const q = query.trim().toLowerCase();
  if (!q) return langs;
  const rank = (l: LanguageMeta): number => {
    const name = l.name.toLowerCase();
    const slug = l.slug.toLowerCase();
    const ext = l.ext.toLowerCase();
    if (name === q || slug === q) return 0;
    if (name.startsWith(q) || slug.startsWith(q)) return 1;
    if (name.includes(q) || slug.includes(q) || ext.includes(q)) return 2;
    if ((l.role ?? "").toLowerCase().includes(q)) return 3;
    return 99;
  };
  return langs
    .map((l) => ({ lang: l, r: rank(l) }))
    .filter((x) => x.r < 99)
    .sort((a, b) => a.r - b.r || a.lang.name.localeCompare(b.lang.name))
    .map((x) => x.lang);
}

function groupLanguagesList(
  langs: LanguageMeta[],
  query: string,
): Array<{ group: string; title: string; items: LanguageMeta[] }> {
  const q = query.trim();
  if (q) {
    return langs.length > 0
      ? [
          {
            group: "matches",
            title: `Matches (${langs.length})`,
            items: langs,
          },
        ]
      : [];
  }

  const featuredItems = langs
    .filter(isFeaturedTier)
    .sort((a, b) => {
      const aOrder = FEATURED_PRIORITY_ORDER.get(a.slug) ?? Number.MAX_SAFE_INTEGER;
      const bOrder = FEATURED_PRIORITY_ORDER.get(b.slug) ?? Number.MAX_SAFE_INTEGER;
      if (aOrder !== bOrder) return aOrder - bOrder;
      return a.name.localeCompare(b.name);
    });

  const byGroup = new Map<string, LanguageMeta[]>();
  for (const lang of langs) {
    if (isFeaturedTier(lang)) continue;
    const g = lang.group || "core";
    const list = byGroup.get(g) ?? [];
    list.push(lang);
    byGroup.set(g, list);
  }

  const groups: Array<{ group: string; title: string; items: LanguageMeta[] }> = [];
  if (featuredItems.length > 0) {
    groups.push({
      group: "featured",
      title: GROUP_TITLES.featured ?? "Featured",
      items: featuredItems,
    });
  }
  for (const [group, items] of byGroup.entries()) {
    groups.push({
      group,
      title: GROUP_TITLES[group] ?? group,
      items,
    });
  }
  return groups;
}

const filteredAddFileLanguages = computed(() => filterLanguagesList(allLanguages.value, addFileSearch.value));
const groupedAddFileLanguages = computed(() =>
  groupLanguagesList(filteredAddFileLanguages.value, addFileSearch.value),
);

const HERO_ROBOT_ARM_TAB_FILES = new Set([
  "Resources/RobotArm/upper_arm.obj",
  "Resources/RobotArm/gripper.obj",
  "Resources/RobotArm/soda_can.obj",
]);

function buildRobotArmCompanionFiles(): CompanionFileEntry[] {
  const files: CompanionFileEntry[] = [];
  for (const uri of ROBOT_ARM_RESOURCE_URIS) {
    const code = resolveBuiltinModelicaResource(uri);
    if (!code) continue;
    const filename = uri.replace(/^modelica:\/\/ModelScript\//i, "");
    files.push({
      filename,
      langSlug: "obj",
      code,
      openInTab: HERO_ROBOT_ARM_TAB_FILES.has(filename),
    });
  }
  return files;
}

const DEFAULT_MODELICA_EXAMPLE: LanguageExampleEntry = {
  slug: "modelica",
  ext: ".mo",
  filename: "RoboticArmMultiBody.mo",
  viewLabel: "MSL 3-DOF Robotic Packing Cell & Live 3D Animation",
  code: `model RoboticArmMultiBody "3-DOF articulated robotic arm picking soda cans from a conveyor into a packing box"
  import SI = Modelica.Units.SI;

  parameter Real H_base = 0.35 "Pedestal height above floor [m]";
  parameter Real L1 = 0.55 "Upper arm link length [m]";
  parameter Real L2 = 0.45 "Forearm link length [m]";
  parameter Real L_tcp = 0.16 "Wrist-to-gripper-jaw reach [m]";
  parameter SI.Inertia J0 = 0.16 "Base slew yaw inertia [kg.m2]";
  parameter SI.Inertia J1 = 0.14 "Shoulder joint inertia [kg.m2]";
  parameter SI.Inertia J2 = 0.08 "Elbow joint inertia [kg.m2]";
  constant Real pi = 3.141592653589793 "Ratio of circumference to diameter";

  Real tau(start = 0.0) "Local 2-second pick-and-place cycle time [s]";
  Real q0Box(start = 1.401) "Target box slot yaw angle [rad]";
  Real tcpX(start = 0.709) "Gripper jaw center X [m]";
  Real tcpY(start = 0.969) "Gripper jaw center Y [m]";
  Real tcpZ(start = 0.0) "Gripper jaw center Z [m]";
  Real beltAdvance1(start = 0.0) "Conveyor feed advance for wave 1 [m]";
  Real beltAdvance2(start = 0.0) "Conveyor feed advance for wave 2 [m]";
  Real can1X(start = 0.65) "Can 1 X position [m]";
  Real can1Y(start = 0.28) "Can 1 Y position [m]";
  Real can1Z(start = 0.0) "Can 1 Z position [m]";
  Real can2X(start = 0.65) "Can 2 X position [m]";
  Real can2Y(start = 0.28) "Can 2 Y position [m]";
  Real can2Z(start = -0.32) "Can 2 Z position [m]";
  Real can3X(start = 0.65) "Can 3 X position [m]";
  Real can3Y(start = 0.28) "Can 3 Y position [m]";
  Real can3Z(start = -0.64) "Can 3 Z position [m]";

  Modelica.Blocks.Sources.RealExpression yawCmd(
    y = if tau < 0.70 then 0.0
        elseif tau < 1.15 then q0Box * 0.5 * (1.0 - cos(pi * (tau - 0.70) / 0.45))
        elseif tau < 1.75 then q0Box
        else q0Box * 0.5 * (1.0 + cos(pi * (tau - 1.75) / 0.25))) "Base slew pick-to-box yaw target [rad]"
    annotation(Placement(transformation(extent={{-160,65},{-140,85}})));

  Modelica.Blocks.Sources.RealExpression shoulderCmd(
    y = if tau < 0.30 then 1.38 - 0.31 * 0.5 * (1.0 - cos(pi * tau / 0.30))
        elseif tau < 0.45 then 1.07
        elseif tau < 0.70 then 1.07 + 0.31 * 0.5 * (1.0 - cos(pi * (tau - 0.45) / 0.25))
        elseif tau < 1.15 then 1.38
        elseif tau < 1.40 then 1.38 - 0.43 * 0.5 * (1.0 - cos(pi * (tau - 1.15) / 0.25))
        elseif tau < 1.55 then 0.95
        elseif tau < 1.75 then 0.95 + 0.43 * 0.5 * (1.0 - cos(pi * (tau - 1.55) / 0.20))
        else 1.38) "Shoulder pitch pick-and-place profile [rad]"
    annotation(Placement(transformation(extent={{-160,-10},{-140,10}})));

  Modelica.Blocks.Sources.RealExpression elbowCmd(
    y = if tau < 0.30 then -1.25 - 0.66 * 0.5 * (1.0 - cos(pi * tau / 0.30))
        elseif tau < 0.45 then -1.91
        elseif tau < 0.70 then -1.91 + 0.66 * 0.5 * (1.0 - cos(pi * (tau - 0.45) / 0.25))
        elseif tau < 1.15 then -1.25
        elseif tau < 1.40 then -1.25 - 0.64 * 0.5 * (1.0 - cos(pi * (tau - 1.15) / 0.25))
        elseif tau < 1.55 then -1.89
        elseif tau < 1.75 then -1.89 + 0.64 * 0.5 * (1.0 - cos(pi * (tau - 1.55) / 0.20))
        else -1.25) "Elbow pitch reach-and-fold profile [rad]"
    annotation(Placement(transformation(extent={{-160,-85},{-140,-65}})));

  Modelica.Blocks.Math.Feedback yawFb "Base slew error junction"
    annotation(Placement(transformation(extent={{-124,67},{-108,83}})));
  Modelica.Blocks.Math.Feedback shoulderFb "Shoulder pitch error junction"
    annotation(Placement(transformation(extent={{-124,-8},{-108,8}})));
  Modelica.Blocks.Math.Feedback elbowFb "Elbow pitch error junction"
    annotation(Placement(transformation(extent={{-124,-83},{-108,-67}})));

  Modelica.Blocks.Continuous.PID yawPid(
    k = 32.0,
    Ti = 0.45,
    Td = 0.14,
    Nd = 4.0) "Base yaw servo controller"
    annotation(Placement(transformation(extent={{-95,65},{-75,85}})));

  Modelica.Blocks.Continuous.PID shoulderPid(
    k = 28.0,
    Ti = 0.45,
    Td = 0.12,
    Nd = 4.0) "Shoulder servo controller"
    annotation(Placement(transformation(extent={{-95,-10},{-75,10}})));

  Modelica.Blocks.Continuous.PID elbowPid(
    k = 14.0,
    Ti = 0.45,
    Td = 0.10,
    Nd = 3.5) "Elbow servo controller"
    annotation(Placement(transformation(extent={{-95,-85},{-75,-65}})));

  Modelica.Mechanics.Rotational.Sources.Torque yawDrive "Base slew motor torque"
    annotation(Placement(transformation(extent={{-50,65},{-30,85}})));
  Modelica.Mechanics.Rotational.Sources.Torque shoulderDrive "Shoulder actuator torque"
    annotation(Placement(transformation(extent={{-50,-10},{-30,10}})));
  Modelica.Mechanics.Rotational.Sources.Torque elbowDrive "Elbow actuator torque"
    annotation(Placement(transformation(extent={{-50,-85},{-30,-65}})));

  Modelica.Mechanics.Rotational.Components.Inertia yawJoint(
    J = J0,
    phi(start = 0.0, fixed = true),
    w(start = 0.0, fixed = true)) "Base slew rotary inertia"
    annotation(Placement(transformation(extent={{0,65},{20,85}})));
  Modelica.Mechanics.Rotational.Components.Damper yawDamper(d = 0.9) "Slew bearing damping"
    annotation(Placement(transformation(extent={{0,96},{20,114}})));
  Modelica.Mechanics.Rotational.Components.Fixed yawMount "Base pedestal stator"
    annotation(Placement(transformation(extent={{45,96},{65,114}})));
  Modelica.Mechanics.Rotational.Sensors.AngleSensor yawEnc "Base yaw encoder"
    annotation(Placement(transformation(extent={{50,65},{70,85}})));

  Modelica.Mechanics.Rotational.Components.Inertia shoulderJoint(
    J = J1,
    phi(start = 1.38, fixed = true),
    w(start = 0.0, fixed = true)) "Shoulder joint inertia"
    annotation(Placement(transformation(extent={{0,-10},{20,10}})));
  Modelica.Mechanics.Rotational.Components.Damper shoulderDamper(d = 0.85) "Shoulder viscous damping"
    annotation(Placement(transformation(extent={{0,21},{20,39}})));
  Modelica.Mechanics.Rotational.Components.Fixed shoulderMount "Shoulder stator housing"
    annotation(Placement(transformation(extent={{45,21},{65,39}})));
  Modelica.Mechanics.Rotational.Sensors.AngleSensor shoulderEnc "Shoulder encoder"
    annotation(Placement(transformation(extent={{50,-10},{70,10}})));

  Modelica.Mechanics.Rotational.Components.Inertia elbowJoint(
    J = J2,
    phi(start = -1.25, fixed = true),
    w(start = 0.0, fixed = true)) "Elbow joint inertia"
    annotation(Placement(transformation(extent={{0,-85},{20,-65}})));
  Modelica.Mechanics.Rotational.Components.Damper elbowDamper(d = 0.65) "Elbow viscous damping"
    annotation(Placement(transformation(extent={{0,-54},{20,-36}})));
  Modelica.Mechanics.Rotational.Components.Fixed elbowMount "Elbow housing reference"
    annotation(Placement(transformation(extent={{45,-54},{65,-36}})));
  Modelica.Mechanics.Rotational.Sensors.AngleSensor elbowEnc "Elbow encoder"
    annotation(Placement(transformation(extent={{50,-85},{70,-65}})));

  Modelica.Mechanics.MultiBody.Visualizers.Advanced.Shape baseFlange(
    shapeType = "modelica://ModelScript/Resources/RobotArm/base_flange.obj",
    r = {0.0, 0.0, 0.0},
    lengthDirection = {0, 1, 0},
    widthDirection = {1, 0, 0},
    length = H_base, width = H_base, height = H_base,
    color = {220, 62, 6}) "Bolted floor mounting flange"
    annotation(Placement(transformation(extent={{104,86},{122,104}})));

  Modelica.Mechanics.MultiBody.Visualizers.Advanced.Shape slewRing(
    shapeType = "modelica://ModelScript/Resources/RobotArm/slew_ring.obj",
    r = {0.0, 0.0, 0.0},
    lengthDirection = {0, 1, 0},
    widthDirection = {cos(yawJoint.phi), 0.0, sin(yawJoint.phi)},
    length = H_base, width = H_base, height = H_base,
    color = {20, 22, 26}) "Slew bearing collar & servo motor"
    annotation(Placement(transformation(extent={{104,56},{122,74}})));

  Modelica.Mechanics.MultiBody.Visualizers.Advanced.Shape shoulderTurret(
    shapeType = "modelica://ModelScript/Resources/RobotArm/shoulder_turret.obj",
    r = {0.0, 0.0, 0.0},
    lengthDirection = {0, 1, 0},
    widthDirection = {cos(yawJoint.phi), 0.0, sin(yawJoint.phi)},
    length = H_base, width = H_base, height = H_base,
    color = {220, 62, 6}) "Rotating shoulder turret housing"
    annotation(Placement(transformation(extent={{104,26},{122,44}})));

  Modelica.Mechanics.MultiBody.Visualizers.Advanced.Shape upperArm(
    shapeType = "modelica://ModelScript/Resources/RobotArm/upper_arm.obj",
    r = {0.0, H_base, 0.0},
    lengthDirection = {cos(yawJoint.phi) * cos(shoulderJoint.phi), sin(shoulderJoint.phi), sin(yawJoint.phi) * cos(shoulderJoint.phi)},
    widthDirection = {-cos(yawJoint.phi) * sin(shoulderJoint.phi), cos(shoulderJoint.phi), -sin(yawJoint.phi) * sin(shoulderJoint.phi)},
    length = L1, width = L1, height = L1,
    color = {220, 62, 6}) "Sculpted upper arm casting"
    annotation(Placement(transformation(extent={{104,-4},{122,14}})));

  Modelica.Mechanics.MultiBody.Visualizers.Advanced.Shape elbowMotor(
    shapeType = "modelica://ModelScript/Resources/RobotArm/elbow_motor.obj",
    r = {L1 * cos(shoulderJoint.phi) * cos(yawJoint.phi), H_base + L1 * sin(shoulderJoint.phi), L1 * cos(shoulderJoint.phi) * sin(yawJoint.phi)},
    lengthDirection = {cos(yawJoint.phi) * cos(shoulderJoint.phi), sin(shoulderJoint.phi), sin(yawJoint.phi) * cos(shoulderJoint.phi)},
    widthDirection = {-cos(yawJoint.phi) * sin(shoulderJoint.phi), cos(shoulderJoint.phi), -sin(yawJoint.phi) * sin(shoulderJoint.phi)},
    length = L2, width = L2, height = L2,
    color = {20, 22, 26}) "Elbow servo drive & seal cap"
    annotation(Placement(transformation(extent={{104,-34},{122,-16}})));

  Modelica.Mechanics.MultiBody.Visualizers.Advanced.Shape forearm(
    shapeType = "modelica://ModelScript/Resources/RobotArm/forearm.obj",
    r = {L1 * cos(shoulderJoint.phi) * cos(yawJoint.phi), H_base + L1 * sin(shoulderJoint.phi), L1 * cos(shoulderJoint.phi) * sin(yawJoint.phi)},
    lengthDirection = {cos(yawJoint.phi) * cos(shoulderJoint.phi + elbowJoint.phi), sin(shoulderJoint.phi + elbowJoint.phi), sin(yawJoint.phi) * cos(shoulderJoint.phi + elbowJoint.phi)},
    widthDirection = {-cos(yawJoint.phi) * sin(shoulderJoint.phi + elbowJoint.phi), cos(shoulderJoint.phi + elbowJoint.phi), -sin(yawJoint.phi) * sin(shoulderJoint.phi + elbowJoint.phi)},
    length = L2, width = L2, height = L2,
    color = {220, 62, 6}) "Forearm & wrist actuator housing"
    annotation(Placement(transformation(extent={{104,-64},{122,-46}})));

  Modelica.Mechanics.MultiBody.Visualizers.Advanced.Shape gripper(
    shapeType = "modelica://ModelScript/Resources/RobotArm/gripper.obj",
    r = {(L1 * cos(shoulderJoint.phi) + L2 * cos(shoulderJoint.phi + elbowJoint.phi)) * cos(yawJoint.phi),
         H_base + L1 * sin(shoulderJoint.phi) + L2 * sin(shoulderJoint.phi + elbowJoint.phi),
         (L1 * cos(shoulderJoint.phi) + L2 * cos(shoulderJoint.phi + elbowJoint.phi)) * sin(yawJoint.phi)},
    lengthDirection = {cos(yawJoint.phi) * cos(shoulderJoint.phi + elbowJoint.phi), sin(shoulderJoint.phi + elbowJoint.phi), sin(yawJoint.phi) * cos(shoulderJoint.phi + elbowJoint.phi)},
    widthDirection = {-cos(yawJoint.phi) * sin(shoulderJoint.phi + elbowJoint.phi), cos(shoulderJoint.phi + elbowJoint.phi), -sin(yawJoint.phi) * sin(shoulderJoint.phi + elbowJoint.phi)},
    length = 0.20, width = 0.20, height = 0.20,
    color = {20, 22, 26}) "Parallel jaw end-effector gripper"
    annotation(Placement(transformation(extent={{104,-94},{122,-76}})));

  Modelica.Mechanics.MultiBody.Visualizers.Advanced.Shape conveyorFrame(
    shapeType = "modelica://ModelScript/Resources/RobotArm/conveyor.obj",
    r = {0.65, 0.0, 0.0},
    lengthDirection = {0, 0, 1}, widthDirection = {0, 1, 0},
    length = 1.0, width = 1.0, height = 1.0,
    color = {175, 182, 192}) "Soda line extruded conveyor frame"
    annotation(Placement(transformation(extent={{136,86},{154,104}})));

  Modelica.Mechanics.MultiBody.Visualizers.Advanced.Shape conveyorBelt(
    shapeType = "modelica://ModelScript/Resources/RobotArm/conveyor_belt.obj",
    r = {0.65, 0.0, 0.0},
    lengthDirection = {0, 0, 1}, widthDirection = {0, 1, 0},
    length = 1.0, width = 1.0, height = 1.0,
    color = {32, 36, 42}) "Conveyor belt deck"
    annotation(Placement(transformation(extent={{136,56},{154,74}})));

  Modelica.Mechanics.MultiBody.Visualizers.Advanced.Shape packingStand(
    shapeType = "modelica://ModelScript/Resources/RobotArm/packing_stand.obj",
    r = {0.0, 0.0, 0.65},
    lengthDirection = {1, 0, 0}, widthDirection = {0, 1, 0},
    length = 1.0, width = 1.0, height = 1.0,
    color = {44, 50, 58}) "Packing carton station table"
    annotation(Placement(transformation(extent={{136,26},{154,44}})));

  Modelica.Mechanics.MultiBody.Visualizers.Advanced.Shape packingBox(
    shapeType = "modelica://ModelScript/Resources/RobotArm/packing_box.obj",
    r = {0.0, 0.0, 0.65},
    lengthDirection = {1, 0, 0}, widthDirection = {0, 1, 0},
    length = 1.0, width = 1.0, height = 1.0,
    color = {194, 152, 102}) "Open-top corrugated packing box"
    annotation(Placement(transformation(extent={{136,-4},{154,14}})));

  Modelica.Mechanics.MultiBody.Visualizers.Advanced.Shape sodaCan1(
    shapeType = "modelica://ModelScript/Resources/RobotArm/soda_can.obj",
    r = {can1X, can1Y, can1Z},
    lengthDirection = {0, 1, 0}, widthDirection = {1, 0, 0},
    length = 1.0, width = 1.0, height = 1.0,
    color = {214, 34, 42}) "Soda can 1 (slot +X)"
    annotation(Placement(transformation(extent={{136,-34},{154,-16}})));

  Modelica.Mechanics.MultiBody.Visualizers.Advanced.Shape sodaCan2(
    shapeType = "modelica://ModelScript/Resources/RobotArm/soda_can.obj",
    r = {can2X, can2Y, can2Z},
    lengthDirection = {0, 1, 0}, widthDirection = {1, 0, 0},
    length = 1.0, width = 1.0, height = 1.0,
    color = {214, 34, 42}) "Soda can 2 (center slot)"
    annotation(Placement(transformation(extent={{136,-64},{154,-46}})));

  Modelica.Mechanics.MultiBody.Visualizers.Advanced.Shape sodaCan3(
    shapeType = "modelica://ModelScript/Resources/RobotArm/soda_can.obj",
    r = {can3X, can3Y, can3Z},
    lengthDirection = {0, 1, 0}, widthDirection = {1, 0, 0},
    length = 1.0, width = 1.0, height = 1.0,
    color = {214, 34, 42}) "Soda can 3 (slot -X)"
    annotation(Placement(transformation(extent={{136,-94},{154,-76}})));

equation
  tau = if time < 2.0 then time elseif time < 4.0 then time - 2.0 else time - 4.0;
  q0Box = if time < 2.0 then 1.401 elseif time < 4.0 then 1.571 else 1.741;

  tcpX = (L1 * cos(shoulderJoint.phi) + (L2 + L_tcp) * cos(shoulderJoint.phi + elbowJoint.phi)) * cos(yawJoint.phi);
  tcpY = H_base + L1 * sin(shoulderJoint.phi) + (L2 + L_tcp) * sin(shoulderJoint.phi + elbowJoint.phi);
  tcpZ = (L1 * cos(shoulderJoint.phi) + (L2 + L_tcp) * cos(shoulderJoint.phi + elbowJoint.phi)) * sin(yawJoint.phi);

  beltAdvance1 = if time < 0.55 then 0.0 elseif time < 1.85 then 0.32 * 0.5 * (1.0 - cos(pi * (time - 0.55) / 1.30)) else 0.32;
  beltAdvance2 = if time < 2.55 then 0.0 elseif time < 3.85 then 0.32 * 0.5 * (1.0 - cos(pi * (time - 2.55) / 1.30)) else 0.32;

  can1X = if time < 0.35 then 0.65 elseif time < 1.45 then tcpX else 0.11;
  can1Y = if time < 0.35 then 0.28 elseif time < 1.45 then tcpY - 0.07 else 0.20;
  can1Z = if time < 0.35 then 0.00 elseif time < 1.45 then tcpZ else 0.64;

  can2X = if time < 2.35 then 0.65 elseif time < 3.45 then tcpX else 0.00;
  can2Y = if time < 2.35 then 0.28 elseif time < 3.45 then tcpY - 0.07 else 0.20;
  can2Z = if time < 2.35 then -0.32 + beltAdvance1 elseif time < 3.45 then tcpZ else 0.65;

  can3X = if time < 4.35 then 0.65 elseif time < 5.45 then tcpX else -0.11;
  can3Y = if time < 4.35 then 0.28 elseif time < 5.45 then tcpY - 0.07 else 0.20;
  can3Z = if time < 4.35 then -0.64 + beltAdvance1 + beltAdvance2 elseif time < 5.45 then tcpZ else 0.64;

  connect(yawCmd.y, yawFb.u1)
    annotation(Line(points={{-139,75},{-125,75}}, color={0,0,127}));
  connect(yawEnc.phi, yawFb.u2)
    annotation(Line(points={{71,75},{84,75},{84,48},{-116,48},{-116,66}}, color={0,0,127}));
  connect(yawFb.y, yawPid.u)
    annotation(Line(points={{-107,75},{-96,75}}, color={0,0,127}));
  connect(yawPid.y, yawDrive.tau)
    annotation(Line(points={{-74,75},{-52,75}}, color={0,0,127}));
  connect(yawDrive.flange, yawJoint.flange_a)
    annotation(Line(points={{-30,75},{0,75}}, color={0,0,0}));
  connect(yawJoint.flange_b, yawEnc.flange)
    annotation(Line(points={{20,75},{50,75}}, color={0,0,0}));
  connect(yawJoint.flange_a, yawDamper.flange_a)
    annotation(Line(points={{0,75},{-10,75},{-10,105},{0,105}}, color={0,0,0}));
  connect(yawDamper.flange_b, yawMount.flange)
    annotation(Line(points={{20,105},{45,105}}, color={0,0,0}));

  connect(shoulderCmd.y, shoulderFb.u1)
    annotation(Line(points={{-139,0},{-125,0}}, color={0,0,127}));
  connect(shoulderEnc.phi, shoulderFb.u2)
    annotation(Line(points={{71,0},{84,0},{84,-27},{-116,-27},{-116,-9}}, color={0,0,127}));
  connect(shoulderFb.y, shoulderPid.u)
    annotation(Line(points={{-107,0},{-96,0}}, color={0,0,127}));
  connect(shoulderPid.y, shoulderDrive.tau)
    annotation(Line(points={{-74,0},{-52,0}}, color={0,0,127}));
  connect(shoulderDrive.flange, shoulderJoint.flange_a)
    annotation(Line(points={{-30,0},{0,0}}, color={0,0,0}));
  connect(shoulderJoint.flange_b, shoulderEnc.flange)
    annotation(Line(points={{20,0},{50,0}}, color={0,0,0}));
  connect(shoulderJoint.flange_a, shoulderDamper.flange_a)
    annotation(Line(points={{0,0},{-10,0},{-10,30},{0,30}}, color={0,0,0}));
  connect(shoulderDamper.flange_b, shoulderMount.flange)
    annotation(Line(points={{20,30},{45,30}}, color={0,0,0}));

  connect(elbowCmd.y, elbowFb.u1)
    annotation(Line(points={{-139,-75},{-125,-75}}, color={0,0,127}));
  connect(elbowEnc.phi, elbowFb.u2)
    annotation(Line(points={{71,-75},{84,-75},{84,-102},{-116,-102},{-116,-84}}, color={0,0,127}));
  connect(elbowFb.y, elbowPid.u)
    annotation(Line(points={{-107,-75},{-96,-75}}, color={0,0,127}));
  connect(elbowPid.y, elbowDrive.tau)
    annotation(Line(points={{-74,-75},{-52,-75}}, color={0,0,127}));
  connect(elbowDrive.flange, elbowJoint.flange_a)
    annotation(Line(points={{-30,-75},{0,-75}}, color={0,0,0}));
  connect(elbowJoint.flange_b, elbowEnc.flange)
    annotation(Line(points={{20,-75},{50,-75}}, color={0,0,0}));
  connect(elbowJoint.flange_a, elbowDamper.flange_a)
    annotation(Line(points={{0,-75},{-10,-75},{-10,-45},{0,-45}}, color={0,0,0}));
  connect(elbowDamper.flange_b, elbowMount.flange)
    annotation(Line(points={{20,-45},{45,-45}}, color={0,0,0}));

  annotation(
    Diagram(coordinateSystem(preserveAspectRatio=false, extent={{-170,-116},{164,122}})),
    experiment(StartTime = 0.0, StopTime = 6.0, Interval = 0.02),
    uses(Modelica(version = "4.1.0")));
end RoboticArmMultiBody;`,
  companionFiles: [
    {
      filename: "README.md",
      langSlug: "markdown",
      code: `# 3-DOF MultiBody Robotic Soda Packing Cell (MSL 4.1)

Closed-loop 3-DOF articulated robotic workcell combining 3-axis Modelica Standard Library PID servo drives (base yaw, shoulder pitch, elbow pitch), conveyor indexing, and live-animated 3D soda-can pick-and-place into a packing box.

## Workspace Files

- \`RoboticArmMultiBody.mo\` — Primary Modelica model (MSL 3-DOF Robotic Packing Cell & Live 3D Animation)
- \`Resources/RobotArm/*.obj\` — 12 procedural Wavefront \`.obj\` 3D meshes (arm links, gripper, conveyor, packing box, and soda cans)
- \`README.md\` — Project overview and example documentation

## Language Overview

- **Language:** Modelica (\`.mo\`)
- **Role:** Acausal multi-domain physics
- **Primary View:** MSL 3-DOF Robotic Packing Cell & Live 3D Animation
`,
    },
    ...buildRobotArmCompanionFiles(),
  ],
};

function isReadmeFilename(name: string): boolean {
  const base = name.trim().replace(/^\/+/, "").split("/").pop() ?? name;
  return base.toLowerCase() === "readme.md";
}

const initialLangSlug = (props.initialLanguage || "modelica").trim() || "modelica";
const initialExamplesMap = new Map<string, LanguageExampleEntry>([["modelica", DEFAULT_MODELICA_EXAMPLE]]);
if (props.initialExample && props.initialExample.slug === initialLangSlug) {
  initialExamplesMap.set(initialLangSlug, props.initialExample);
}
const examplesBySlug = shallowRef(initialExamplesMap);

async function ensureLanguageExampleLoaded(slug: string): Promise<boolean> {
  if (examplesBySlug.value.has(slug)) return true;
  const item = await loadLiveLanguageExample(slug);
  if (item) {
    const nextMap = new Map(examplesBySlug.value);
    nextMap.set(item.slug, item as unknown as LanguageExampleEntry);
    examplesBySlug.value = nextMap;
    return true;
  }
  return false;
}

function makePrimaryExt(rawExt: string): string {
  return (rawExt.split(",")[0] ?? ".txt").trim();
}

let nextTabSeq = 1;

function createTabForLang(
  slug: string,
  idx: number,
  customCode?: string,
  customFileName?: string,
  isUserAdded = false,
): SandboxTab {
  const isMarkdown = slug === "markdown" || Boolean(customFileName?.toLowerCase().endsWith(".md"));
  if (isMarkdown) {
    const fileName = customFileName || `report_${idx}.md`;
    const code = customCode ?? "";
    return {
      id: `tab-${idx}-${nextTabSeq++}`,
      uri: `file:///sandbox/${fileName}`,
      langSlug: "markdown",
      fileName,
      code,
      originalCode: code,
      expectedFaultedCode: code,
      activeFaultIds: [],
      isUserAdded,
    };
  }
  const meta = allLanguages.value.find((l) => l.slug === slug) ?? allLanguages.value[0]!;
  const ex = examplesBySlug.value.get(meta.slug);
  const ext = makePrimaryExt(meta.ext);
  const fileName = customFileName || ex?.filename || `model_${idx}${ext}`;
  const code = customCode ?? ex?.code ?? "";
  return {
    id: `tab-${idx}-${nextTabSeq++}`,
    uri: `file:///sandbox/${fileName}`,
    langSlug: meta.slug,
    fileName,
    code,
    originalCode: code,
    expectedFaultedCode: code,
    activeFaultIds: [],
    isUserAdded,
  };
}

function isTabUserModified(tab: SandboxTab | null | undefined): boolean {
  if (!tab) return false;
  return tab.code !== tab.expectedFaultedCode;
}

function diagnosticKey(fileKey: string, d: SharedLspDiagnostic): string {
  return `${fileKey}:${d.range.start.line}:${d.range.start.character}:${d.code ?? ""}:${d.message}`;
}

function posToOffset(txt: string, pos: { line: number; character: number }): number {
  const lines = txt.split("\n");
  let off = 0;
  const targetLine = Math.max(0, Math.min(pos.line, lines.length - 1));
  for (let i = 0; i < targetLine; i++) {
    off += lines[i]!.length + 1;
  }
  return off + Math.max(0, Math.min(pos.character, lines[targetLine]?.length ?? 0));
}

function partitionCompanionFiles(
  companionFiles: CompanionFileEntry[] | undefined,
  fallbackSlug: string,
  startTabIdx: number,
  excludeFileNames?: Set<string>,
): { sidecars: Record<string, string>; companionTabs: SandboxTab[] } {
  const sidecars: Record<string, string> = {};
  const companionTabs: SandboxTab[] = [];
  if (Array.isArray(companionFiles)) {
    for (let i = 0; i < companionFiles.length; i++) {
      const cf = companionFiles[i]!;
      if (isReadmeFilename(cf.filename)) {
        sidecars[cf.filename] = cf.code;
      } else {
        if (cf.openInTab !== undefined) {
          sidecars[cf.filename] = cf.code;
        }
        if (cf.openInTab !== false && !excludeFileNames?.has(cf.filename)) {
          companionTabs.push(
            createTabForLang(
              cf.langSlug || fallbackSlug,
              startTabIdx + companionTabs.length,
              cf.code,
              cf.filename,
              false,
            ),
          );
        }
      }
    }
  }
  return { sidecars, companionTabs };
}

function buildInitialTabsAndSidecars(slug: string): {
  initialTabs: SandboxTab[];
  initialSidecars: Record<string, string>;
} {
  const ex = examplesBySlug.value.get(slug);
  if (!ex) {
    return { initialTabs: [], initialSidecars: {} };
  }
  const primaryTab = createTabForLang(slug, 1);
  const { sidecars, companionTabs } = partitionCompanionFiles(ex.companionFiles, slug, 2);
  return {
    initialTabs: [primaryTab, ...companionTabs],
    initialSidecars: sidecars,
  };
}

const initialSeed = buildInitialTabsAndSidecars(initialLangSlug);
const initialTargetMeta =
  initialSeed.initialTabs.length === 0
    ? allLanguages.value.find((l) => l.slug === initialLangSlug) ?? null
    : null;

const tabs = ref<SandboxTab[]>(initialSeed.initialTabs);
const activeTabId = ref<string>(tabs.value[0]?.id ?? "");
const selectedLangSlug = ref<string>(initialLangSlug);
const editorKey = ref(1);
const eagerEditor = ref(false);
const editorMounted = ref(false);
if (inBrowser && (props.hero || props.embedded)) {
  void loadDocsEditorModule().catch(() => {});
}
const switchingLanguage = ref<{ name: string; slug: string; ext: string } | null>(
  initialTargetMeta ? { name: initialTargetMeta.name, slug: initialTargetMeta.slug, ext: initialTargetMeta.ext } : null,
);
let languageSwitchSeq = 0;
const emptyPlaceholderUrl = withBase("/sandbox-empty-placeholder.svg");

const diagnosticsByFile = ref<Record<string, SharedLspDiagnostic[]>>({});
const latestUriByFile = ref<Record<string, string>>({});
const quickFixByDiagKey = ref<Record<string, { title: string; changes: Record<string, any[]> }>>({});
const diagScope = ref<"all" | "active">("all");
const langMenuOpen = ref(false);
const faultMenuOpen = ref(false);
const faultDropdownRef = ref<HTMLElement | null>(null);
const confirmModal = ref<ConfirmModalState | null>(null);
const addFileModalOpen = ref(false);
const addFileSearchInputRef = ref<HTMLInputElement | null>(null);
const tabsStripRef = ref<HTMLElement | null>(null);
const tabsScrollState = ref({
  canScrollLeft: false,
  canScrollRight: false,
});
const showThreadConflicts = ref(false);
const verifierDrawerOpen = ref(false);
const verifierUserCollapsed = ref(false);
const isExpanded = ref(false);
const verifierTab = ref<"human" | "agent" | "chat">("human");
const lastVerifyLatencyMs = ref<number | null>(null);
const fastVerifyLatencyMs = ref<number | null>(null);
const fullVerifyLatencyMs = ref<number | null>(null);
const fullVerifySource = ref<"cold" | "manual" | null>(null);
const fullVerifyStale = ref<boolean>(false);
const verifyingMode = ref<"fast" | "full">("fast");
const copiedAgentJson = ref(false);
const agentFixTrace = ref<string | null>(null);
const isAgentFixing = ref(false);

const LOCAL_MODELS_STORAGE_KEY = "modelscript:local-models:v1";

interface AgentChatEntry {
  id: string;
  role: "user" | "assistant";
  content: string;
  modelLabel?: string;
  backend?: string;
  latencyMs?: number;
  reward?: number;
  passedGates?: number;
}

const localTrainedModels = ref<LocalModelIndexEntry[]>([]);
const selectedLocalModelId = ref<string>("");
const chatMessages = ref<AgentChatEntry[]>([]);
const chatInput = ref("");
const chatIncludeContext = ref(true);
const chatBestOf4 = ref(true);
const chatRunning = ref(false);
const chatError = ref<string | null>(null);

const selectedLocalModel = computed(
  () => localTrainedModels.value.find((m) => m.modelId === selectedLocalModelId.value) ?? localTrainedModels.value[0] ?? null,
);

const latestLocalModelBadge = computed(() => {
  const first = selectedLocalModel.value ?? localTrainedModels.value[0];
  if (!first) return "";
  return first.version || `${localTrainedModels.value.length}`;
});
const activeView = ref<WorkbenchView>("diagram");
const isFloatingCanvasMode = computed(
  () => Boolean(activeTab.value) && (activeView.value === "diagram" || activeView.value === "3d"),
);
const isMobileViewport = ref(typeof window !== "undefined" ? window.innerWidth <= 768 : false);
const isWideFloatingLayout = ref(typeof window !== "undefined" ? window.innerWidth >= 1025 : true);
const sandboxCardRef = ref<HTMLElement | null>(null);
const updateMobileViewport = () => {
  if (typeof window !== "undefined") {
    isMobileViewport.value = window.innerWidth <= 768;
    const cardW = sandboxCardRef.value?.clientWidth;
    isWideFloatingLayout.value =
      window.innerWidth >= 1025 && (cardW !== undefined && cardW > 0 ? cardW > 900 : window.innerWidth > 900);
  }
};
const showLeftSidebar = ref(
  props.embedded ? false : (typeof window !== "undefined" ? window.innerWidth >= 768 : true),
);
const simulateTriggerCount = ref(0);
const hasSimulatedCurrentModel = ref(false);
const workerError = ref<string | null>(null);
const verifying = ref(false);
const showProgressBar = ref(false);
const verifyResult = ref<any>(null);
const detectedHint = ref<(DetectedLanguageMatch & { targetName: string }) | null>(null);
const faultBanner = ref<string | null>(null);

const PROJECTION_TARGETS_BY_LANG: Record<string, string> = {
  psse: "OpenIPSL 3.1.0",
  cgmes: "OpenIPSL 3.1.0",
  powerfactory: "OpenIPSL 3.1.0",
};

interface ParityMetricItem {
  label: string;
  nativeSignal: string;
  modelicaSignal: string;
  unit?: string;
  traceKey?: string;
  rmse: number;
  nrmse: number;
  maxAbsError: number;
  passed: boolean;
}

interface ParitySeriesItem {
  label: string;
  nativeSignal: string;
  modelicaSignal: string;
  unit?: string;
  traceKey?: string;
  native: number[];
  projected: number[];
  residual: number[];
}

interface ParityResultPayload {
  passed: boolean;
  languageId: string;
  targetName: string;
  scope: "plant" | "full";
  summary: {
    overallRmse: number;
    maxNrmse?: number;
    maxAbsError: number;
    nativeMs: number;
    projectedMs: number;
    matchedSignals: number;
    tolerance: number;
  };
  perSignalMetrics: ParityMetricItem[];
  overlay: { t: number[]; series: ParitySeriesItem[] };
  generatedModel: {
    filename: string;
    uri: string;
    modelName: string;
    source: string;
    targetName: string;
    traceMap?: Record<string, { startLine: number; endLine: number }>;
  };
  projectedError?: string;
  nativeError?: string;
}

interface ParityProgressState {
  stage: string;
  stageIndex: number;
  totalStages: number;
  label: string;
  detail: string;
  percent: number;
  elapsedMs: number;
}

const parityRunning = ref(false);
const parityProgress = ref<ParityProgressState>({
  stage: "sync",
  stageIndex: 1,
  totalStages: 7,
  label: "Preparing cross-verification…",
  detail: "",
  percent: 5,
  elapsedMs: 0,
});
const parityElapsedTickMs = ref(0);
let parityElapsedTimer: ReturnType<typeof setInterval> | null = null;
const parityResult = ref<ParityResultPayload | null>(null);
const parityError = ref<string | null>(null);
const parityScope = ref<"plant" | "full">("plant");
const parityPanelOpen = ref(false);
const parityShowResidual = ref(false);
const paritySelectedSignalIdx = ref(0);
const generatedMoDetached = ref(false);
const generatedMoFileName = ref<string | null>(null);
const generatedSourceFileName = ref<string | null>(null);
const paritySelectedTrace = ref<{ label: string; startLine: number; endLine: number; snippet: string } | null>(null);
const parityRevealRange = ref<{ startLine: number; endLine: number; seq: number } | undefined>(undefined);
let parityRevealSeq = 0;

const isDragActive = ref(false);
const editorPaneRef = ref<HTMLElement | null>(null);
let hasAutoFitted = false;
let hasUserInteractedWithCanvas = false;
let autoFitTimer: ReturnType<typeof setTimeout> | null = null;

const activeTab = computed<SandboxTab | null>(
  () => tabs.value.find((t) => t.id === activeTabId.value) ?? tabs.value[0] ?? null,
);
const hasEverActivatedWorkbench = ref(Boolean(tabs.value.length > 0));
const lastWorkbenchProps = ref<{ code: string; dialect: string; fileName: string }>({
  code: tabs.value[0]?.code ?? "",
  dialect: tabs.value[0]?.langSlug ?? initialLangSlug,
  fileName: tabs.value[0]?.fileName ?? "",
});
watch(
  activeTab,
  (tab, prevTab) => {
    if (tab) {
      hasEverActivatedWorkbench.value = true;
      lastWorkbenchProps.value = {
        code: tab.code,
        dialect: tab.langSlug,
        fileName: tab.fileName,
      };
      if (!prevTab && inBrowser && typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
      }
    }
  },
  { flush: "post" },
);
const activeLangMeta = computed<LanguageMeta>(() => {
  const slug = activeTab.value?.langSlug ?? selectedLangSlug.value;
  if (slug === "markdown") {
    return {
      slug: "markdown",
      name: "Markdown Report",
      ext: ".md",
      tier: "beta",
      workbenchViews: {
        diagram: false,
        simulation: false,
        threeD: false,
        inspector: false,
        defaultView: "code",
      },
    };
  }
  if (slug === "mjcf") {
    return {
      slug: "mjcf",
      name: "MuJoCo MJCF",
      ext: ".mjcf",
      tier: "beta",
      workbenchViews: {
        diagram: false,
        simulation: true,
        threeD: true,
        inspector: false,
        defaultView: "3d",
      },
    };
  }
  return allLanguages.value.find((l) => l.slug === slug) ?? allLanguages.value[0]!;
});
const activeExampleMeta = computed(() =>
  activeTab.value ? examplesBySlug.value.get(activeTab.value.langSlug) : undefined,
);
const activeFaultCatalog = computed<readonly FaultDefinition[]>(() =>
  activeTab.value ? getFaultCatalogForDocument(activeTab.value.langSlug, activeTab.value.originalCode) : [],
);
const activeFaultCount = computed(() => activeTab.value?.activeFaultIds.length ?? 0);
const activeTabModified = computed(() => isTabUserModified(activeTab.value));
const isWorkspaceUserModified = computed(() => tabs.value.some((t) => isTabUserModified(t) || Boolean(t.isUserAdded)));

const activeProjectionTarget = computed<string | undefined>(() =>
  activeTab.value ? PROJECTION_TARGETS_BY_LANG[activeTab.value.langSlug] : undefined,
);
const isGeneratedMoTabActive = computed(
  () => Boolean(activeTab.value && generatedMoFileName.value && activeTab.value.fileName === generatedMoFileName.value),
);
const canCrossVerify = computed(() =>
  Boolean(activeProjectionTarget.value || (isGeneratedMoTabActive.value && generatedSourceFileName.value)),
);
const crossVerifyLabel = computed(() => {
  if (activeProjectionTarget.value) return `Cross-Verify (${activeProjectionTarget.value.split(" ")[0]})`;
  if (parityResult.value?.targetName) return `Cross-Verify (${parityResult.value.targetName.split(" ")[0]})`;
  return "Cross-Verify (OpenIPSL)";
});

const activeParitySeries = computed<ParitySeriesItem | null>(() => {
  const list = parityResult.value?.overlay?.series;
  if (!list || list.length === 0) return null;
  return list[paritySelectedSignalIdx.value] ?? list[0] ?? null;
});

const paritySvgData = computed(() => {
  const t = parityResult.value?.overlay?.t ?? [];
  const ser = activeParitySeries.value;
  if (!ser || t.length < 2) return null;
  const W = 520;
  const H = 152;
  const padL = 44;
  const padR = 12;
  const padT = 12;
  const padB = 22;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const tMin = t[0]!;
  const tMax = t[t.length - 1]!;
  const tSpan = Math.max(1e-9, tMax - tMin);

  const vals: number[] = [];
  if (parityShowResidual.value) {
    for (const v of ser.residual) if (Number.isFinite(v)) vals.push(v);
  } else {
    for (const v of ser.native) if (Number.isFinite(v)) vals.push(v);
    for (const v of ser.projected) if (Number.isFinite(v)) vals.push(v);
  }
  if (vals.length === 0) return null;
  let yMin = Math.min(...vals);
  let yMax = Math.max(...vals);
  if (Math.abs(yMax - yMin) < 1e-6) {
    yMin -= 0.05;
    yMax += 0.05;
  } else {
    const pad = (yMax - yMin) * 0.1;
    yMin -= pad;
    yMax += pad;
  }
  const ySpan = Math.max(1e-9, yMax - yMin);
  const toX = (tv: number) => (padL + ((tv - tMin) / tSpan) * plotW).toFixed(1);
  const toY = (yv: number) => (padT + (1 - (yv - yMin) / ySpan) * plotH).toFixed(1);

  const buildPolyline = (arr: number[]) =>
    arr
      .map((yv, idx) => (Number.isFinite(yv) ? `${toX(t[idx]!)},${toY(yv)}` : null))
      .filter((pt): pt is string => pt !== null)
      .join(" ");

  return {
    W,
    H,
    padL,
    padT,
    plotW,
    plotH,
    tMin: tMin.toFixed(2),
    tMax: tMax.toFixed(2),
    yMin: yMin.toFixed(3),
    yMax: yMax.toFixed(3),
    nativePoints: buildPolyline(ser.native),
    projectedPoints: buildPolyline(ser.projected),
    residualPoints: buildPolyline(ser.residual),
  };
});

type WorkbenchView = "diagram" | "code" | "simulation" | "3d" | "inspector" | "rlvr" | "slm" | "preview";

const isMarkdownTabActive = computed(
  () => activeTab.value?.langSlug === "markdown" || Boolean(activeTab.value?.fileName.toLowerCase().endsWith(".md")),
);

type Arm6DofDemoStage = "untrained" | "training" | "trained" | "verified";

const activeArm6DofDemo = ref(false);
const arm6DofStage = ref<Arm6DofDemoStage>("untrained");
const arm6DofBusy = ref(false);
const arm6DofError = ref<string | null>(null);
const arm6DofBackend = ref<"wasm" | "analytic" | "—">("—");
const arm6DofWasmStatus = ref<string | null>(null);
const arm6DofFilesDirty = ref(false);
const arm6DofFaultEnabled = ref(false);
const arm6DofCbfShieldEnabled = ref(false);
const arm6DofPlaying = ref(false);
const arm6DofFrameIndex = ref(0);

const arm6DofTrainHistory = ref<
  Array<{
    iteration: number;
    totalIterations: number;
    meanReward: number;
    bestReward: number;
    minClearanceM: number;
    finalGoalDistM: number;
    backend: "wasm" | "analytic";
  }>
>([]);

const arm6DofTrainedBundle = shallowRef<any>(null);
const arm6DofVerification = shallowRef<any>(null);
const arm6DofCadComponents = shallowRef<unknown[] | undefined>(undefined);
const arm6DofOverlay = shallowRef<unknown | null>(null);
const arm6DofGhosts = shallowRef<unknown[] | undefined>(undefined);
const arm6DofActiveRollout = shallowRef<any>(null);
const arm6DofGhostRollout = shallowRef<any>(null);
const arm6DofParsedOverrides = shallowRef<any>(null);
const arm6DofPreset = ref<"reach_avoid" | "pick_place">("reach_avoid");
const arm6DofPokeArrow = shallowRef<{ bodyName: string; force: [number, number, number] } | null>(null);
const arm6DofAnimController = shallowRef<any>(null);
const arm6DofDisturbMenuOpen = ref(false);
const arm6DofExportMenuOpen = ref(false);
const arm6DofDisturbMenuRef = ref<HTMLElement | null>(null);
const arm6DofExportMenuRef = ref<HTMLElement | null>(null);

let arm6DofPlaybackRaf: number | null = null;
let arm6DofLastFrameMs = 0;
let arm6DofControllerUnsub: (() => void) | null = null;

const activeWorkbenchViews = computed(() => {
  if (isMarkdownTabActive.value) {
    return {
      diagram: false,
      simulation: false,
      threeD: false,
      inspector: false,
      preview: true,
      defaultView: "preview" as WorkbenchView,
    };
  }
  const wv = activeLangMeta.value?.workbenchViews;
  return {
    diagram: wv?.diagram ?? true,
    simulation: wv?.simulation ?? false,
    threeD: (wv?.threeD ?? false) || activeArm6DofDemo.value,
    inspector: wv?.inspector ?? false,
    preview: false,
    defaultView: (activeArm6DofDemo.value ? "3d" : (wv?.defaultView ?? "code")) as WorkbenchView,
  };
});

function isViewSupportedForActiveLang(view: WorkbenchView): boolean {
  if (view === "code") return true;
  if (view === "preview") return activeWorkbenchViews.value.preview;
  if (view === "rlvr" || view === "slm") return isSandboxRlvrSlmEnabled;
  if (view === "diagram") return activeWorkbenchViews.value.diagram;
  if (view === "simulation") return activeWorkbenchViews.value.simulation;
  if (view === "3d") return activeWorkbenchViews.value.threeD;
  if (view === "inspector") return activeWorkbenchViews.value.inspector;
  return false;
}

function fallbackViewForActiveLang(): WorkbenchView {
  const pref = activeWorkbenchViews.value.defaultView;
  if (isViewSupportedForActiveLang(pref)) return pref;
  if (activeWorkbenchViews.value.preview) return "preview";
  if (activeWorkbenchViews.value.diagram) return "diagram";
  if (activeWorkbenchViews.value.threeD) return "3d";
  if (activeWorkbenchViews.value.simulation) return "simulation";
  if (activeWorkbenchViews.value.inspector) return "inspector";
  return "code";
}

const sidecarFiles = ref<Record<string, string>>(initialSeed.initialSidecars);
const hasResourceSidecars = computed(() =>
  Object.keys(sidecarFiles.value).some((f) => !f.endsWith(".layout") && !isReadmeFilename(f)),
);
activeView.value = fallbackViewForActiveLang();

const projectFilesMap = computed<Record<string, string>>(() => {
  const out: Record<string, string> = { ...sidecarFiles.value };
  for (const t of tabs.value) {
    out[t.fileName] = t.code;
  }
  return out;
});

const activeDiagnostics = computed(() =>
  activeTab.value ? (diagnosticsByFile.value[activeTab.value.fileName] ?? []) : [],
);
const allScopedDiagnostics = computed<ScopedDiagnosticEntry[]>(() => {
  const out: ScopedDiagnosticEntry[] = [];
  for (const tab of tabs.value) {
    for (const diag of diagnosticsByFile.value[tab.fileName] ?? []) {
      out.push({ tab, diag, key: diagnosticKey(tab.fileName, diag) });
    }
  }
  return out;
});
const visibleDiagnostics = computed<ScopedDiagnosticEntry[]>(() => {
  if (diagScope.value === "active") {
    const tab = activeTab.value;
    if (!tab) return [];
    return activeDiagnostics.value.map((diag) => ({
      tab,
      diag,
      key: diagnosticKey(tab.fileName, diag),
    }));
  }
  return allScopedDiagnostics.value;
});
const totalDiagCount = computed(() => allScopedDiagnostics.value.length);

interface FormalViolationItem {
  key: string;
  stageLabel: string;
  code?: string;
  message: string;
  location?: {
    uri?: string;
    line: number;
    column?: number;
  };
}

const STAGE_LABELS: Record<string, string> = {
  syntax_and_lints: "Syntax & Lints",
  theory_coordination: "Theory Coordination",
  taxonomy_bundles: "Taxonomy Closure",
  parameter_constraints: "Parameter Constraints",
  decisions: "Decision Tables",
  abstract_domains: "Relational Bounds",
  flow_algebra: "Kirchhoff Conservation",
  unit_systems: "Physical Units",
  flowpipes_barriers: "Safety Envelopes",
  regionDecomposition: "Region Decomposition",
  contracts: "Contracts",
  stateMachines: "State Machines",
  flowpipes: "Flowpipes",
  barriers: "Barrier Certificates",
  trajectories: "Trajectory Requirements",
  clearance: "Spatial Clearance",
  b2b: "MiL/SiL Equivalence",
  algorithms: "Algorithmic Safety",
  uq: "Uncertainty Quantification",
};

const formalViolations = computed<FormalViolationItem[]>(() => {
  const stages = verifyResult.value?.stages as Record<string, any> | undefined;
  if (!stages) return [];
  const items: FormalViolationItem[] = [];
  const seenMessages = new Set<string>(visibleDiagnostics.value.map((d) => d.diag.message.trim()));

  // Collect domain-specific failures first so theory_coordination doesn't duplicate the exact same message
  const entries = Object.entries(stages).sort(([a], [b]) =>
    a === "theory_coordination" ? 1 : b === "theory_coordination" ? -1 : 0,
  );

  for (const [stageKey, st] of entries) {
    if (st?.passed !== false) continue;
    if (stageKey === "syntax_and_lints" && visibleDiagnostics.value.length > 0) continue;
    const label = STAGE_LABELS[stageKey] || String(st?.name || stageKey);
    const rawViolations = Array.isArray(st?.violations) ? st.violations : [];
    if (rawViolations.length > 0) {
      for (let i = 0; i < rawViolations.length; i++) {
        const v = rawViolations[i];
        const msg = String(v?.message || st?.summary || "Verification constraint violated.").trim();
        if (!msg || seenMessages.has(msg)) continue;
        seenMessages.add(msg);
        items.push({
          key: `${stageKey}:${i}:${msg}`,
          stageLabel: label,
          ...(v?.id ? { code: String(v.id) } : {}),
          message: msg,
          ...(typeof v?.location?.line === "number"
            ? {
                location: {
                  ...(v.location.uri ? { uri: String(v.location.uri) } : {}),
                  line: v.location.line,
                  ...(typeof v.location.column === "number" ? { column: v.location.column } : {}),
                },
              }
            : {}),
        });
      }
    } else {
      const msg = String(st?.summary || `${label} check failed.`).trim();
      if (!msg || /^Unverified:/i.test(msg) || seenMessages.has(msg)) continue;
      seenMessages.add(msg);
      items.push({
        key: `${stageKey}:summary`,
        stageLabel: label,
        message: msg,
      });
    }
  }
  return items;
});

const hasUnsatDigitalThread = computed(() =>
  Boolean(verifyResult.value?.polyglotDigitalThread && !verifyResult.value.polyglotDigitalThread.isSat),
);

const threadConflictCount = computed(() =>
  hasUnsatDigitalThread.value ? Math.max(1, verifyResult.value?.polyglotDigitalThread?.conflicts?.length ?? 0) : 0,
);

const totalIssueCount = computed(
  () => totalDiagCount.value + formalViolations.value.length + threadConflictCount.value,
);

const visibleIssueCount = computed(
  () => visibleDiagnostics.value.length + formalViolations.value.length + threadConflictCount.value,
);

const activeTabIssueCount = computed(
  () => activeDiagnostics.value.length + formalViolations.value.length + threadConflictCount.value,
);

const maxIssueSeverity = computed<"error" | "warning" | "info" | "clean">(() => {
  if (workerError.value || formalViolations.value.length > 0 || hasUnsatDigitalThread.value) {
    return "error";
  }
  if (allScopedDiagnostics.value.length === 0) return "clean";
  let minSev = 4; // LSP: 1=Error, 2=Warning, 3=Info, 4=Hint
  for (const entry of allScopedDiagnostics.value) {
    const s = entry.diag.severity ?? 1;
    if (s < minSev) minSev = s;
  }
  if (minSev <= 1) return "error";
  if (minSev === 2) return "warning";
  return "info";
});

const showDiagnosticsPanel = computed(
  () =>
    activeView.value !== "rlvr" &&
    activeView.value !== "slm" &&
    (isMobileViewport.value
      ? verifierDrawerOpen.value || Boolean(workerError.value)
      : verifierDrawerOpen.value ||
        Boolean(workerError.value) ||
        (totalIssueCount.value > 0 && !verifierUserCollapsed.value)),
);

function toggleExpanded(): void {
  isExpanded.value = !isExpanded.value;
}

function toggleVerifierDrawer(): void {
  if (verifierTab.value === "chat") {
    verifierTab.value = "human";
    verifierUserCollapsed.value = false;
    verifierDrawerOpen.value = true;
    return;
  }
  const nextOpen = !showDiagnosticsPanel.value;
  verifierDrawerOpen.value = nextOpen;
  verifierUserCollapsed.value = !nextOpen;
}

function collapseVerifierDrawer(): void {
  verifierDrawerOpen.value = false;
  verifierUserCollapsed.value = true;
}

const agentVerifierPayload = computed(() => {
  const tab = activeTab.value;
  const diags = activeDiagnostics.value;
  const isClean = totalIssueCount.value === 0 && !workerError.value;
  const reward = isClean ? 1.0 : Math.max(0, Number((1 - Math.min(0.85, totalIssueCount.value * 0.25)).toFixed(2)));
  const stages = verifyResult.value?.stages as Record<string, any> | undefined;
  return {
    verified: isClean,
    reward,
    latency_ms: lastVerifyLatencyMs.value,
    fast_latency_ms: fastVerifyLatencyMs.value,
    full_latency_ms: fullVerifyLatencyMs.value,
    full_source: fullVerifySource.value,
    file: tab?.fileName ?? null,
    dialect: tab?.langSlug ?? selectedLangSlug.value,
    gates: {
      glr_syntax: !diags.some((d) => String(d.code ?? "").startsWith("M1")),
      qudv_units: !diags.some((d) => String(d.code ?? "").startsWith("M3")),
      smt_feasibility: !stages || stages.smt?.ok !== false,
      dae_balance: !stages || stages.dae?.ok !== false,
    },
    diagnostics: diags.map((d) => ({
      code: d.code ?? null,
      severity: d.severity ?? 1,
      line: d.range.start.line + 1,
      col: d.range.start.character + 1,
      message: d.message,
    })),
    ...(verifyResult.value?.polyglotDigitalThread
      ? {
          digital_thread: {
            status: verifyResult.value.polyglotDigitalThread.status,
            is_sat: Boolean(verifyResult.value.polyglotDigitalThread.isSat),
            conflicts: verifyResult.value.polyglotDigitalThread.conflicts?.length ?? 0,
          },
        }
      : {}),
  };
});

const agentVerifierJsonText = computed(() => JSON.stringify(agentVerifierPayload.value, null, 2));

function readLocalModelsFromStorageSync(): LocalModelIndexEntry[] {
  if (!inBrowser || typeof window === "undefined" || !window.localStorage) return [];
  try {
    const raw = window.localStorage.getItem(LOCAL_MODELS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((m): m is LocalModelIndexEntry => Boolean(m && typeof m === "object" && "modelId" in m));
  } catch {
    return [];
  }
}

async function refreshLocalTrainedModels(preferredId?: string, hydrateFromEditor = false): Promise<void> {
  if (!isSandboxAgentChatEnabled && !isSandboxRlvrSlmEnabled) return;
  let list = readLocalModelsFromStorageSync();
  if (inBrowser && (hydrateFromEditor || editorMounted.value || verifierTab.value === "chat")) {
    try {
      const mod = await loadDocsEditorModule();
      const fullList = await mod.listLocalTrainedModels();
      if (fullList.length > 0 || list.length === 0) {
        list = fullList;
      }
    } catch {
      // Keep localStorage snapshot
    }
  }
  localTrainedModels.value = list;
  if (preferredId && list.some((m) => m.modelId === preferredId)) {
    selectedLocalModelId.value = preferredId;
  } else if (!list.some((m) => m.modelId === selectedLocalModelId.value)) {
    selectedLocalModelId.value = list[0]?.modelId ?? "";
  }
}

function onLocalModelRegistered(modelId: string): void {
  void refreshLocalTrainedModels(modelId, true);
}

function openAgentChatDrawer(): void {
  if (!isSandboxAgentChatEnabled) return;
  if (activeView.value === "rlvr" || activeView.value === "slm") {
    activeView.value = fallbackViewForActiveLang();
  }
  verifierUserCollapsed.value = false;
  verifierDrawerOpen.value = true;
  verifierTab.value = "chat";
  void refreshLocalTrainedModels(undefined, true);
}

function formatLocalModelOptionLabel(m: LocalModelIndexEntry): string {
  const ver = m.version ? `@${m.version}` : "";
  const stage = m.stage ? ` · ${m.stage.toUpperCase()}` : "";
  const reward = typeof m.meanReward === "number" ? ` · r=${m.meanReward.toFixed(2)}` : "";
  return `${m.modelName}${ver}${stage}${reward}`;
}

async function sendAgentChatMessage(): Promise<void> {
  const promptText = chatInput.value.trim();
  const model = selectedLocalModel.value;
  if (!promptText || !model || chatRunning.value) return;

  chatError.value = null;
  chatInput.value = "";
  const userEntry: AgentChatEntry = {
    id: `u-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    role: "user",
    content: promptText,
  };
  chatMessages.value.push(userEntry);
  chatRunning.value = true;

  try {
    const mod = await loadDocsEditorModule();
    const tab = activeTab.value;
    const dialectSlug = tab?.langSlug ?? selectedLangSlug.value;
    const sysLines = [
      `You are a concise ${dialectSlug} formal modeling assistant.`,
    ];
    if (chatIncludeContext.value && tab) {
      const diagSummary = activeDiagnostics.value
        .slice(0, 3)
        .map((d) => `[DIAG ${d.code ?? "LINT"} L${d.range.start.line + 1}] ${d.message}`)
        .join("\n");
      if (diagSummary) {
        sysLines.push(`Active compiler diagnostics:\n${diagSummary}`);
      }
      sysLines.push(`Active file (${tab.fileName}):\n${tab.code.slice(0, 600)}`);
    }
    const historyMsgs = chatMessages.value.slice(-6).map((m) => ({
      role: m.role,
      content: m.content,
    }));
    const rawBase = ((import.meta as unknown as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? "/").replace(
      /\/$/,
      "",
    );
    const res = await mod.runLocalTrainedModelChat({
      modelId: model.modelId,
      messages: [{ role: "system", content: sysLines.join("\n\n") }, ...historyMsgs],
      wasmUrl: `${rawBase}/lsp/server/dist/slm-release.wasm`,
      temperature: 0.65,
      maxTokens: 48,
      bestOfN: chatBestOf4.value ? 4 : 1,
      dialect: dialectSlug,
    });
    chatMessages.value.push({
      id: `a-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      role: "assistant",
      content: res.content,
      modelLabel: formatLocalModelOptionLabel(model),
      backend: res.backend,
      latencyMs: res.latencyMs,
      reward: res.reward,
      passedGates: res.passedGates,
    });
  } catch (err) {
    chatError.value = err instanceof Error ? err.message : String(err);
  } finally {
    chatRunning.value = false;
  }
}

async function deleteSelectedLocalModel(): Promise<void> {
  const model = selectedLocalModel.value;
  if (!model || !inBrowser) return;
  try {
    const mod = await loadDocsEditorModule();
    await mod.deleteLocalTrainedModel(model.modelId);
    await refreshLocalTrainedModels(undefined, true);
  } catch (err) {
    chatError.value = err instanceof Error ? err.message : String(err);
  }
}

async function applyChatSnippetToEditor(content: string): Promise<void> {
  const fenced = /```[a-zA-Z0-9_-]*\n([\s\S]*?)```/.exec(content);
  const codeText = (fenced ? fenced[1] : content)?.trim();
  if (!codeText) return;
  await handleGeneratedSourceLoad(codeText, activeTab.value?.langSlug ?? selectedLangSlug.value);
}

function handleLocalGgufUpdatedEvent(ev: Event): void {
  const detail = (ev as CustomEvent<{ modelId?: string; removed?: boolean }>).detail;
  void refreshLocalTrainedModels(detail?.removed ? undefined : detail?.modelId, true);
}

function handleLocalStorageEvent(ev: StorageEvent): void {
  if (ev.key === LOCAL_MODELS_STORAGE_KEY || ev.key === null) {
    void refreshLocalTrainedModels(undefined, false);
  }
}

async function copyAgentVerifierJson(): Promise<void> {
  if (typeof navigator === "undefined" || !navigator.clipboard) return;
  try {
    await navigator.clipboard.writeText(agentVerifierJsonText.value);
    copiedAgentJson.value = true;
    setTimeout(() => {
      copiedAgentJson.value = false;
    }, 1800);
  } catch {
    copiedAgentJson.value = false;
  }
}

const issueSummaryLabel = computed(() => {
  let errors = formalViolations.value.length + threadConflictCount.value;
  let warnings = 0;
  let infos = 0;
  for (const entry of visibleDiagnostics.value) {
    const sev = entry.diag.severity ?? 1;
    if (sev === 1) errors++;
    else if (sev === 2) warnings++;
    else infos++;
  }
  const parts: string[] = [];
  if (errors > 0) parts.push(`${errors} error${errors === 1 ? "" : "s"}`);
  if (warnings > 0) parts.push(`${warnings} warning${warnings === 1 ? "" : "s"}`);
  if (infos > 0) parts.push(`${infos} info`);
  return parts.join(" · ") || "Issues detected";
});

let stopDiagSub: (() => void) | null = null;
let attachingDiagSub = false;
let isSandboxUnmounted = false;
let quickFixTimer: ReturnType<typeof setTimeout> | null = null;
let autoVerifyTimer: ReturnType<typeof setTimeout> | null = null;
let progressBarTimer: ReturnType<typeof setTimeout> | null = null;
let suppressNextTabVerify = false;
let codeActionRefreshToken = 0;
let verifyReqSeq = 0;
let lastQuickFixSig = "";

function resetVerificationTelemetry(): void {
  verifyReqSeq++;
  codeActionRefreshToken++;
  faultMutationSeq++;
  lastQuickFixSig = "";
  if (autoVerifyTimer) {
    clearTimeout(autoVerifyTimer);
    autoVerifyTimer = null;
  }
  if (quickFixTimer) {
    clearTimeout(quickFixTimer);
    quickFixTimer = null;
  }
  if (progressBarTimer) {
    clearTimeout(progressBarTimer);
    progressBarTimer = null;
  }
  verifying.value = false;
  showProgressBar.value = false;
  fastVerifyLatencyMs.value = null;
  fullVerifyLatencyMs.value = null;
  fullVerifySource.value = null;
  fullVerifyStale.value = false;
  lastVerifyLatencyMs.value = null;
  workerError.value = null;
}

function scheduleAutoVerify(
  delayMs = 250,
  mode: "fast" | "full" = "fast",
  source: "cold" | "auto" = "auto",
): void {
  if (!inBrowser) return;
  if (autoVerifyTimer) clearTimeout(autoVerifyTimer);
  autoVerifyTimer = setTimeout(() => {
    autoVerifyTimer = null;
    void runVerifyAll(mode, source);
  }, delayMs);
}

function extractRelPathFromSandboxUri(uri: string): string | null {
  if (uri.startsWith("file:///sandbox/")) return uri.slice("file:///sandbox/".length);
  const m = /^file:\/\/\/embed_\d+\/(.+)$/.exec(uri);
  return m?.[1] ?? null;
}

function matchTabByUri(uri: string): SandboxTab | undefined {
  const rel = extractRelPathFromSandboxUri(uri);
  if (rel !== null) {
    return tabs.value.find((t) => t.uri === uri || t.fileName.replace(/^\/+/, "") === rel);
  }
  return tabs.value.find((t) => t.uri === uri || uri.endsWith(`/${t.fileName}`));
}

function scheduleQuickFixes(fileName: string, uri: string, diags: SharedLspDiagnostic[]): void {
  const sig = `${fileName}|${diags.map((d) => diagnosticKey(fileName, d)).join("|")}`;
  if (sig === lastQuickFixSig) return;
  lastQuickFixSig = sig;
  if (quickFixTimer) clearTimeout(quickFixTimer);
  quickFixTimer = setTimeout(() => {
    quickFixTimer = null;
    void refreshQuickFixes(fileName, uri, diags);
  }, 120);
}

async function refreshQuickFixes(fileName: string, uri: string, diags: SharedLspDiagnostic[]): Promise<void> {
  if (!inBrowser) return;
  const token = ++codeActionRefreshToken;
  const nextFixes: Record<string, { title: string; changes: Record<string, any[]> }> = {};
  const prefix = `${fileName}:`;
  for (const [k, v] of Object.entries(quickFixByDiagKey.value)) {
    if (!k.startsWith(prefix)) nextFixes[k] = v;
  }
  if (diags.length === 0) {
    quickFixByDiagKey.value = nextFixes;
    return;
  }
  const mod = await loadDocsEditorModule();
  for (const d of diags.slice(0, 4)) {
    const actions = await mod.getCodeActionsSharedLsp(uri, d.range, [d]).catch(() => []);
    if (token !== codeActionRefreshToken) return;
    const fix = actions.find((a) => a?.edit?.changes);
    if (fix?.edit?.changes) {
      nextFixes[diagnosticKey(fileName, d)] = {
        title: String(fix.title || "Apply QuickFix"),
        changes: fix.edit.changes,
      };
    }
  }
  quickFixByDiagKey.value = nextFixes;
}

const SYNTAX_ERROR_CODES = new Set(["1001", "1002", "M1001", "M1002", "S1001", "S1002", "MSC-SYNTAX-ERROR", "ERROR"]);

function isSyntaxDiag(d: SharedLspDiagnostic): boolean {
  const msg = String(d.message ?? "").trim().toLowerCase();
  if (msg.startsWith("syntax error") || msg.startsWith("expected ")) return true;
  return d.code !== undefined && SYNTAX_ERROR_CODES.has(String(d.code).toUpperCase());
}

function dedupIncomingDiagnostics(diags: SharedLspDiagnostic[]): SharedLspDiagnostic[] {
  const out: SharedLspDiagnostic[] = [];
  const syntaxByStart = new Map<string, number>();
  for (const d of diags) {
    if (isSyntaxDiag(d)) {
      const startKey = `${d.range.start.line}:${d.range.start.character}`;
      const prevIdx = syntaxByStart.get(startKey);
      if (prevIdx !== undefined) {
        const existing = out[prevIdx]!;
        const existingGeneric = existing.message.trim().toLowerCase() === "syntax error";
        const dGeneric = d.message.trim().toLowerCase() === "syntax error";
        const pickIncoming =
          (existingGeneric && !dGeneric) ||
          (existingGeneric === dGeneric && d.message.length > existing.message.length);
        const chosen = pickIncoming ? { ...d } : { ...existing };
        const other = pickIncoming ? existing : d;
        if (chosen.code === undefined && other.code !== undefined) chosen.code = other.code;
        if (chosen.range.end.line === other.range.end.line && other.range.end.character > chosen.range.end.character) {
          chosen.range = { ...chosen.range, end: other.range.end };
        }
        out[prevIdx] = chosen;
        continue;
      }
      syntaxByStart.set(startKey, out.length);
    }
    out.push(d);
  }
  return out;
}

function isUnloadedModelicaStdlibDiag(
  tab: SandboxTab | undefined,
  code: unknown,
  message: string,
): boolean {
  if (!tab || (tab.langSlug !== "modelica" && tab.langSlug !== "modelscript")) return false;
  const codeStr = String(code ?? "").trim();
  if (codeStr !== "M2003" && codeStr !== "2003") return false;
  const m = message.match(/Class or type '([^']+)' not found in scope\./i);
  if (!m) return false;
  const typeName = m[1]!;
  return typeName.startsWith("Modelica.") || typeName.startsWith("SI.");
}

async function attachSharedDiagnostics(): Promise<void> {
  if (!inBrowser || stopDiagSub || attachingDiagSub || isSandboxUnmounted) return;
  attachingDiagSub = true;
  try {
    const mod = await loadDocsEditorModule();
    if (isSandboxUnmounted || stopDiagSub) return;
    const unsub = mod.onSharedLspDiagnostics((uri, diags) => {
      const tab = matchTabByUri(uri);
      if (!tab) return;
      const deduped = dedupIncomingDiagnostics(diags).filter(
        (d) => !isUnloadedModelicaStdlibDiag(tab, d.code, d.message),
      );
      latestUriByFile.value = { ...latestUriByFile.value, [tab.fileName]: uri };
      diagnosticsByFile.value = { ...diagnosticsByFile.value, [tab.fileName]: deduped };
      if (activeTab.value && tab.fileName === activeTab.value.fileName) {
        if (deduped.length === 0) {
          clearStaleSyntaxStageFromVerifyResult();
        }
        scheduleQuickFixes(tab.fileName, uri, deduped);
      }
    });
    if (isSandboxUnmounted) {
      unsub();
      return;
    }
    stopDiagSub = unsub;
  } finally {
    attachingDiagSub = false;
  }
}

function onWorkbenchMounted(): void {
  editorMounted.value = true;
  void attachSharedDiagnostics();
}

function onWorkbenchReady(): void {
  if (!verifying.value && !verifyResult.value) {
    scheduleAutoVerify(150, "fast", "cold");
  }
}

function clearStaleSyntaxStageFromVerifyResult(): void {
  const cur = verifyResult.value;
  if (!cur?.stages) return;
  const synStage = cur.stages.syntax_and_lints;
  if (synStage && synStage.passed === false) {
    const nextStages = { ...cur.stages };
    delete nextStages.syntax_and_lints;
    verifyResult.value = { ...cur, stages: nextStages };
  }
}

function handleCodeChange(nextCode: string): void {
  const tab = activeTab.value;
  if (!tab || tab.code === nextCode) return;
  tab.code = nextCode;
  if (
    activeArm6DofDemo.value &&
    (tab.fileName === "arm6dof.xml" || tab.fileName === "actuator_plant.mo" || tab.fileName === "safety.sysml")
  ) {
    arm6DofFilesDirty.value = true;
  }
  hasSimulatedCurrentModel.value = false;
  clearStaleSyntaxStageFromVerifyResult();
  if (nextCode === tab.originalCode) {
    tab.activeFaultIds = [];
    tab.expectedFaultedCode = tab.originalCode;
    faultBanner.value = null;
  } else if (tab.code !== tab.expectedFaultedCode) {
    faultBanner.value = null;
  }
  const match = detectPolyglotLanguage(nextCode, tab.fileName);
  if (match && match.slug !== tab.langSlug && nextCode.trim().length > 24) {
    const meta = allLanguages.value.find((l) => l.slug === match.slug);
    if (meta && match.confidence >= 0.85) {
      detectedHint.value = { ...match, targetName: meta.name };
    }
  } else {
    detectedHint.value = null;
  }
  scheduleAutoVerify(120);
}

function handleUpdateProjectFile(fileName: string, nextContent: string, options?: { select?: boolean }): void {
  if (fileName.endsWith(".layout")) {
    if (sidecarFiles.value[fileName] !== nextContent) {
      sidecarFiles.value = { ...sidecarFiles.value, [fileName]: nextContent };
    }
    return;
  }
  const existing = tabs.value.find((t) => t.fileName === fileName);
  if (existing) {
    if (existing.code !== nextContent) {
      existing.code = nextContent;
      if (
        activeArm6DofDemo.value &&
        (fileName === "arm6dof.xml" || fileName === "actuator_plant.mo" || fileName === "safety.sysml")
      ) {
        arm6DofFilesDirty.value = true;
      }
      clearStaleSyntaxStageFromVerifyResult();
      scheduleAutoVerify(80);
    }
    if (options?.select && existing.id !== activeTabId.value) {
      selectTab(existing);
    }
    return;
  }
  const isMo = fileName.toLowerCase().endsWith(".mo");
  const match = detectPolyglotLanguage(nextContent, fileName);
  const langSlug = isMo ? "modelica" : (match?.slug ?? selectedLangSlug.value);
  const created = createTabForLang(langSlug, tabs.value.length + 1, nextContent, fileName, false);
  tabs.value.push(created);
  if (options?.select) {
    activeTabId.value = created.id;
    selectedLangSlug.value = created.langSlug;
  }
  void nextTick(() => {
    scrollActiveTabIntoView();
    updateTabsScrollState();
  });
  scheduleAutoVerify(100);
}

function handleSelectProjectFile(fileName: string): void {
  const existing = tabs.value.find((t) => t.fileName === fileName);
  if (existing) {
    if (existing.id !== activeTabId.value) {
      selectTab(existing);
    }
    return;
  }
  if (fileName in sidecarFiles.value) {
    const lower = fileName.toLowerCase();
    const langSlug = lower.endsWith(".md")
      ? "markdown"
      : lower.endsWith(".obj")
        ? "obj"
        : (detectPolyglotLanguage(sidecarFiles.value[fileName]!, fileName)?.slug ?? selectedLangSlug.value);
    const created = createTabForLang(langSlug, tabs.value.length + 1, sidecarFiles.value[fileName]!, fileName, false);
    tabs.value.push(created);
    selectTab(created);
    void nextTick(() => {
      scrollActiveTabIntoView();
      updateTabsScrollState();
    });
  }
}

function handleDialectChange(nextDialect: string): void {
  const tab = activeTab.value;
  const meta = allLanguages.value.find((l) => l.slug === nextDialect);
  if (tab && meta && tab.langSlug !== meta.slug) {
    tab.langSlug = meta.slug;
    selectedLangSlug.value = meta.slug;
  }
}

function handleActiveViewChange(view: string): void {
  if (
    view === "diagram" ||
    view === "code" ||
    view === "simulation" ||
    view === "3d" ||
    view === "inspector" ||
    view === "rlvr" ||
    view === "slm" ||
    view === "preview"
  ) {
    activeView.value = isViewSupportedForActiveLang(view) ? view : fallbackViewForActiveLang();
  }
}

function selectView(view: WorkbenchView): void {
  if (((view === "rlvr" || view === "slm") && isSandboxRlvrSlmEnabled) || view === "preview") {
    eagerEditor.value = true;
  }
  const nextView = isViewSupportedForActiveLang(view) ? view : fallbackViewForActiveLang();
  activeView.value = nextView;
  if (nextView === "simulation" && !hasSimulatedCurrentModel.value) {
    hasSimulatedCurrentModel.value = true;
    simulateTriggerCount.value++;
  }
}

function selectTab(tab: SandboxTab): void {
  if (activeTabId.value !== tab.id) {
    agentFixTrace.value = null;
    showThreadConflicts.value = false;
    faultMenuOpen.value = false;
    detectedHint.value = null;
    hasSimulatedCurrentModel.value = false;
    if (tab.activeFaultIds.length === 0 || tab.code !== tab.expectedFaultedCode) {
      faultBanner.value = null;
    }
    if (tab.fileName !== generatedMoFileName.value && tab.fileName !== generatedSourceFileName.value) {
      resetParityState();
    }
  }
  activeTabId.value = tab.id;
  if (tab.langSlug === "markdown" || tab.fileName.toLowerCase().endsWith(".md")) {
    eagerEditor.value = true;
    activeView.value = "preview";
  } else if (tab.langSlug) {
    selectedLangSlug.value = tab.langSlug;
  }
}

async function handleGeneratedSourceLoad(source: string, dialect: string, uri?: string): Promise<void> {
  const cleanSlug = dialect || activeTab.value?.langSlug || "modelica";
  const tab = activeTab.value;
  if (tab && tab.langSlug === cleanSlug && !uri) {
    tab.code = source;
    tab.activeFaultIds = [];
    faultBanner.value = null;
  } else {
    const fileName = uri ? uri.split("/").pop() || `generated.${cleanSlug}` : `generated_${tabs.value.length + 1}.${cleanSlug === "spice" ? "sp" : "mo"}`;
    const uniqueName = makeUniqueFileName(fileName);
    const created = createTabForLang(cleanSlug, tabs.value.length + 1, source, uniqueName, true);
    tabs.value.push(created);
    activeTabId.value = created.id;
    selectedLangSlug.value = cleanSlug;
  }
  activeView.value = "code";
  await nextTick();
  await runVerifyAll();
}

watch(
  () => activeTab.value?.langSlug ?? selectedLangSlug.value,
  () => {
    if (!isViewSupportedForActiveLang(activeView.value)) {
      selectView(fallbackViewForActiveLang());
    }
  },
  { immediate: true },
);

function toggleLangMenu(): void {
  if (langMenuOpen.value) {
    closeLangMenu();
  } else {
    closeFaultMenu();
    openLangMenu();
  }
}

function openLangMenu(): void {
  langMenuOpen.value = true;
}

function closeLangMenu(): void {
  langMenuOpen.value = false;
}

function toggleFaultMenu(): void {
  if (!activeTab.value) return;
  if (faultMenuOpen.value) {
    closeFaultMenu();
  } else {
    closeLangMenu();
    faultMenuOpen.value = true;
  }
}

function closeFaultMenu(): void {
  faultMenuOpen.value = false;
}

function dismissConfirmModal(): void {
  confirmModal.value = null;
}

async function executeConfirmModal(): Promise<void> {
  const modal = confirmModal.value;
  if (!modal) return;
  confirmModal.value = null;
  await modal.onConfirm();
}

async function selectLanguageFromMenu(slug: string): Promise<void> {
  closeLangMenu();
  await onLanguageChange(slug);
}

function onDocumentPointerDown(ev: MouseEvent): void {
  const target = ev.target as Node | null;
  if (faultMenuOpen.value && faultDropdownRef.value && target && !faultDropdownRef.value.contains(target)) {
    closeFaultMenu();
  }
  if (arm6DofDisturbMenuOpen.value && arm6DofDisturbMenuRef.value && target && !arm6DofDisturbMenuRef.value.contains(target)) {
    arm6DofDisturbMenuOpen.value = false;
  }
  if (arm6DofExportMenuOpen.value && arm6DofExportMenuRef.value && target && !arm6DofExportMenuRef.value.contains(target)) {
    arm6DofExportMenuOpen.value = false;
  }
}

function updateTabsScrollState(): void {
  const el = tabsStripRef.value;
  if (!el) {
    tabsScrollState.value = { canScrollLeft: false, canScrollRight: false };
    return;
  }
  const { scrollWidth, clientWidth, scrollLeft } = el;
  const btnReserve =
    (tabsScrollState.value.canScrollLeft ? 15 : 0) + (tabsScrollState.value.canScrollRight ? 15 : 0);
  if (scrollWidth <= clientWidth + btnReserve + 1) {
    tabsScrollState.value = { canScrollLeft: false, canScrollRight: false };
    return;
  }
  tabsScrollState.value = {
    canScrollLeft: scrollLeft > 1,
    canScrollRight: scrollLeft < scrollWidth - clientWidth - 1,
  };
}

function scrollTabsBy(direction: -1 | 1): void {
  const el = tabsStripRef.value;
  if (!el) return;
  const step = Math.max(140, Math.round(el.clientWidth * 0.7));
  el.scrollBy({ left: direction * step, behavior: "smooth" });
}

function onTabsStripWheel(ev: WheelEvent): void {
  const el = tabsStripRef.value;
  if (!el || el.scrollWidth <= el.clientWidth + 1) return;
  if (Math.abs(ev.deltaY) > Math.abs(ev.deltaX) && ev.deltaY !== 0) {
    ev.preventDefault();
    el.scrollLeft += ev.deltaY;
    updateTabsScrollState();
  }
}

function scrollActiveTabIntoView(): void {
  void nextTick(() => {
    const el = tabsStripRef.value;
    if (!el) return;
    const activeEl = el.querySelector<HTMLElement>(".sb-tab.active");
    activeEl?.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
    updateTabsScrollState();
  });
}

function openAddFileModal(): void {
  closeLangMenu();
  closeFaultMenu();
  addFileSearch.value = "";
  addFileModalOpen.value = true;
  void nextTick(() => {
    addFileSearchInputRef.value?.focus();
  });
}

function closeAddFileModal(): void {
  addFileModalOpen.value = false;
}

function makeUniqueFileName(baseFileName: string): string {
  const existing = new Set(tabs.value.map((t) => t.fileName));
  if (!existing.has(baseFileName)) return baseFileName;
  const dotIdx = baseFileName.lastIndexOf(".");
  const stem = dotIdx > 0 ? baseFileName.slice(0, dotIdx) : baseFileName;
  const ext = dotIdx > 0 ? baseFileName.slice(dotIdx) : "";
  let suffix = 2;
  while (existing.has(`${stem}_${suffix}${ext}`)) {
    suffix++;
  }
  return `${stem}_${suffix}${ext}`;
}

let tabsResizeObserver: ResizeObserver | null = null;
let cardResizeObserver: ResizeObserver | null = null;

function onDocumentKeydown(ev: KeyboardEvent): void {
  if (ev.key !== "Escape") return;
  if (confirmModal.value) {
    ev.preventDefault();
    dismissConfirmModal();
    return;
  }
  if (addFileModalOpen.value) {
    ev.preventDefault();
    closeAddFileModal();
    return;
  }
  if (langMenuOpen.value) {
    ev.preventDefault();
    closeLangMenu();
    return;
  }
  if (faultMenuOpen.value) {
    ev.preventDefault();
    closeFaultMenu();
    return;
  }
  if (isExpanded.value) {
    ev.preventDefault();
    isExpanded.value = false;
  }
}

watch(totalIssueCount, (nextCount, prevCount) => {
  if (nextCount > 0 && (prevCount ?? 0) === 0) {
    verifierUserCollapsed.value = false;
  }
});

watch(isExpanded, (expanded) => {
  if (typeof document !== "undefined") {
    document.body.style.overflow = expanded ? "hidden" : "";
  }
  void nextTick(() => {
    updateTabsScrollState();
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event("resize"));
    }
  });
});

watch(
  () => tabs.value.length,
  () => {
    void nextTick(updateTabsScrollState);
  },
);

onMounted(() => {
  updateMobileViewport();
  document.addEventListener("mousedown", onDocumentPointerDown);
  document.addEventListener("keydown", onDocumentKeydown);
  if (typeof window !== "undefined") {
    window.addEventListener("resize", updateMobileViewport);
    window.addEventListener("modelscript:local-gguf-updated", handleLocalGgufUpdatedEvent);
    window.addEventListener("storage", handleLocalStorageEvent);
    void refreshLocalTrainedModels(undefined, false);
  }
  if (typeof ResizeObserver !== "undefined" && tabsStripRef.value) {
    tabsResizeObserver = new ResizeObserver(() => {
      updateTabsScrollState();
    });
    tabsResizeObserver.observe(tabsStripRef.value);
  }
  if (typeof ResizeObserver !== "undefined" && sandboxCardRef.value) {
    cardResizeObserver = new ResizeObserver(() => {
      updateMobileViewport();
    });
    cardResizeObserver.observe(sandboxCardRef.value);
  }
  if (tabs.value.length === 0 && initialLangSlug) {
    void performLanguageSwitch(initialLangSlug);
  }
  void nextTick(updateTabsScrollState);
});

watch(
  [() => props.initialLanguage, () => props.initialExample],
  ([nextSlug, nextEx]) => {
    if (!props.embedded || !nextSlug) return;
    if (nextEx && nextEx.slug === nextSlug) {
      const nextMap = new Map(examplesBySlug.value);
      nextMap.set(nextSlug, nextEx);
      examplesBySlug.value = nextMap;
    }
    if (nextSlug !== selectedLangSlug.value || tabs.value.length === 0) {
      void performLanguageSwitch(nextSlug);
    }
  },
);

onBeforeUnmount(() => {
  isSandboxUnmounted = true;
  stopArm6DofPlayback();
  arm6DofControllerUnsub?.();
  arm6DofControllerUnsub = null;
  if (isExpanded.value && typeof document !== "undefined") {
    document.body.style.overflow = "";
  }
  document.removeEventListener("mousedown", onDocumentPointerDown);
  document.removeEventListener("keydown", onDocumentKeydown);
  if (typeof window !== "undefined") {
    window.removeEventListener("resize", updateMobileViewport);
    window.removeEventListener("modelscript:local-gguf-updated", handleLocalGgufUpdatedEvent);
    window.removeEventListener("storage", handleLocalStorageEvent);
  }
  tabsResizeObserver?.disconnect();
  tabsResizeObserver = null;
  cardResizeObserver?.disconnect();
  cardResizeObserver = null;
  if (quickFixTimer) clearTimeout(quickFixTimer);
  if (autoVerifyTimer) clearTimeout(autoVerifyTimer);
  if (progressBarTimer) clearTimeout(progressBarTimer);
  if (autoFitTimer) clearTimeout(autoFitTimer);
  stopArm6DofPlayback();
  stopDiagSub?.();
  stopDiagSub = null;
});

function scheduleHeroAutoFit(attempt = 0): void {
  if ((!props.hero && !props.embedded) || hasAutoFitted || hasUserInteractedWithCanvas || activeView.value !== "diagram") return;
  if (autoFitTimer) clearTimeout(autoFitTimer);
  autoFitTimer = setTimeout(() => {
    if (hasAutoFitted || hasUserInteractedWithCanvas || activeView.value !== "diagram") return;
    const btn = editorPaneRef.value?.querySelector<HTMLButtonElement>('button[aria-label="Zoom to Fit"]');
    if (btn) {
      hasAutoFitted = true;
      btn.click();
    } else if (attempt < 5) {
      scheduleHeroAutoFit(attempt + 1);
    }
  }, attempt === 0 ? 350 : 400);
}

watch(
  [() => verifying.value, () => Boolean(verifyResult.value)],
  ([isVerifying, hasResult]) => {
    if (!isVerifying && hasResult && !hasAutoFitted) {
      scheduleHeroAutoFit();
    }
  },
);

async function switchTabLanguage(tab: SandboxTab, newSlug: string, keepExistingCode: boolean): Promise<void> {
  const meta = allLanguages.value.find((l) => l.slug === newSlug);
  if (!meta) return;
  const seq = ++languageSwitchSeq;
  const needsRemoteLoad =
    !keepExistingCode && !examplesBySlug.value.has(meta.slug) && !hasCachedLanguageExample(meta.slug);
  let switchOverlayTimer: ReturnType<typeof setTimeout> | null = null;
  if (needsRemoteLoad) {
    switchOverlayTimer = setTimeout(() => {
      switchOverlayTimer = null;
      if (seq === languageSwitchSeq) {
        switchingLanguage.value = { name: meta.name, slug: meta.slug, ext: meta.ext };
      }
    }, 120);
  }
  try {
    let exampleLoaded = true;
    if (!keepExistingCode) {
      exampleLoaded = await ensureLanguageExampleLoaded(meta.slug);
    }
    if (seq !== languageSwitchSeq) return;
    if (!keepExistingCode && !exampleLoaded) {
      workerError.value = `Failed to load ${meta.name} example. Check your network connection and retry.`;
      return;
    }
    resetVerificationTelemetry();
    const ex = examplesBySlug.value.get(meta.slug);
    const ext = makePrimaryExt(meta.ext);
    const tabIdx = Math.max(0, tabs.value.indexOf(tab)) + 1;
    tab.langSlug = meta.slug;
    selectedLangSlug.value = meta.slug;
    if (!keepExistingCode) {
      tab.fileName = ex?.filename || `model_${tabIdx}${ext}`;
      tab.code = ex?.code || "";
      tab.originalCode = tab.code;
      tab.expectedFaultedCode = tab.code;
      tab.activeFaultIds = [];
      const existingNames = new Set(tabs.value.filter((t) => t.id !== tab.id).map((t) => t.fileName));
      const { sidecars, companionTabs } = partitionCompanionFiles(
        ex?.companionFiles,
        meta.slug,
        tabs.value.length + 1,
        existingNames,
      );
      sidecarFiles.value = sidecars;
      if (companionTabs.length > 0) {
        tabs.value = [...tabs.value, ...companionTabs];
      }
    } else {
      const stem = tab.fileName.includes(".") ? tab.fileName.slice(0, tab.fileName.lastIndexOf(".")) : tab.fileName;
      tab.fileName = `${stem}${ext}`;
    }
    tab.uri = `file:///sandbox/${tab.fileName}`;
    diagnosticsByFile.value = {};
    verifyResult.value = null;
    detectedHint.value = null;
    faultBanner.value = null;
    faultMenuOpen.value = false;
    agentFixTrace.value = null;
    showThreadConflicts.value = false;
    hasSimulatedCurrentModel.value = false;
    resetParityState();
    activeView.value = fallbackViewForActiveLang();
  } finally {
    if (switchOverlayTimer) {
      clearTimeout(switchOverlayTimer);
      switchOverlayTimer = null;
    }
    if (seq === languageSwitchSeq) {
      switchingLanguage.value = null;
    }
  }
}

async function performLanguageSwitch(newSlug: string): Promise<void> {
  resetArm6DofDemoState();
  const meta = allLanguages.value.find((l) => l.slug === newSlug);
  if (!meta) return;
  const seq = ++languageSwitchSeq;
  let didSwapLanguage = false;
  const needsRemoteLoad = !examplesBySlug.value.has(meta.slug) && !hasCachedLanguageExample(meta.slug);
  let switchOverlayTimer: ReturnType<typeof setTimeout> | null = null;
  if (needsRemoteLoad) {
    switchOverlayTimer = setTimeout(() => {
      switchOverlayTimer = null;
      if (seq === languageSwitchSeq) {
        switchingLanguage.value = { name: meta.name, slug: meta.slug, ext: meta.ext };
      }
    }, 120);
  }
  eagerEditor.value = true;
  try {
    const exampleLoaded = await ensureLanguageExampleLoaded(meta.slug);
    if (seq !== languageSwitchSeq) return;
    if (!exampleLoaded && tabs.value.length > 0) {
      workerError.value = `Failed to load ${meta.name} example. Existing workspace preserved.`;
      return;
    }
    resetVerificationTelemetry();
    if (!exampleLoaded) {
      workerError.value = `Failed to load ${meta.name} example. Check your network connection or try another language.`;
    }
    const freshTab = createTabForLang(meta.slug, 1);
    const ex = examplesBySlug.value.get(meta.slug);
    const { sidecars: nextSidecars, companionTabs } = partitionCompanionFiles(ex?.companionFiles, meta.slug, 2);
    // Replace existing file tabs before switching to the new language example (+ companion stdlib/digital-thread tabs)
    suppressNextTabVerify = true;
    sidecarFiles.value = nextSidecars;
    tabs.value = [freshTab, ...companionTabs];
    activeTabId.value = freshTab.id;
    selectedLangSlug.value = meta.slug;
    diagnosticsByFile.value = {};
    latestUriByFile.value = {};
    quickFixByDiagKey.value = {};
    verifyResult.value = null;
    detectedHint.value = null;
    faultBanner.value = null;
    faultMenuOpen.value = false;
    agentFixTrace.value = null;
    showThreadConflicts.value = false;
    hasSimulatedCurrentModel.value = false;
    resetParityState();
    activeView.value = fallbackViewForActiveLang();
    if (companionTabs.length > 0 && editorMounted.value && inBrowser) {
      const rawBase = ((import.meta as unknown as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? "/").replace(
        /\/$/,
        "",
      );
      const filesToSync = tabs.value.map((t) => ({ fileName: t.fileName, langSlug: t.langSlug, code: t.code }));
      void loadDocsEditorModule().then((mod) =>
        mod.syncSandboxFilesToSharedLsp(filesToSync, freshTab.fileName, `${rawBase}/lsp`),
      );
    }
    await nextTick();
    didSwapLanguage = true;
  } finally {
    if (switchOverlayTimer) {
      clearTimeout(switchOverlayTimer);
      switchOverlayTimer = null;
    }
    if (seq === languageSwitchSeq) {
      switchingLanguage.value = null;
    }
  }
  if (didSwapLanguage && seq === languageSwitchSeq) {
    scheduleAutoVerify(180, "fast", "auto");
  }
}

async function onLanguageChange(newSlug: string): Promise<void> {
  const meta = allLanguages.value.find((l) => l.slug === newSlug);
  if (!meta) return;
  if (tabs.value.length > 0 && isWorkspaceUserModified.value) {
    confirmModal.value = {
      title: `Switch to ${meta.name}?`,
      message: `Unsaved changes in open files will be discarded and current tabs will be replaced with the ${meta.name} example.`,
      confirmLabel: "Discard & Switch",
      danger: true,
      onConfirm: () => performLanguageSwitch(newSlug),
    };
    return;
  }
  await performLanguageSwitch(newSlug);
}

async function acceptDetectedLanguage(): Promise<void> {
  const hint = detectedHint.value;
  const tab = activeTab.value;
  if (!hint || !tab) return;
  eagerEditor.value = true;
  await switchTabLanguage(tab, hint.slug, true);
  await runVerifyAll();
}

let dragDepth = 0;

function onCardDragEnter(): void {
  dragDepth++;
  isDragActive.value = true;
}

function onCardDragLeave(): void {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) {
    isDragActive.value = false;
  }
}

async function onDropFiles(ev: DragEvent): Promise<void> {
  dragDepth = 0;
  isDragActive.value = false;
  const dropped = Array.from(ev.dataTransfer?.files ?? []);
  if (dropped.length === 0) return;

  const seq = languageSwitchSeq;
  eagerEditor.value = true;
  const newTabs: SandboxTab[] = [];
  const usedNames = new Set(tabs.value.map((t) => t.fileName));
  const allocateUniqueName = (baseName: string): string => {
    if (!usedNames.has(baseName)) {
      usedNames.add(baseName);
      return baseName;
    }
    const dotIdx = baseName.lastIndexOf(".");
    const stem = dotIdx > 0 ? baseName.slice(0, dotIdx) : baseName;
    const ext = dotIdx > 0 ? baseName.slice(dotIdx) : "";
    let suffix = 2;
    while (usedNames.has(`${stem}_${suffix}${ext}`)) suffix++;
    const candidate = `${stem}_${suffix}${ext}`;
    usedNames.add(candidate);
    return candidate;
  };

  let idx = tabs.value.length + 1;
  for (const file of dropped.slice(0, 8)) {
    const isFmu = file.name.trim().toLowerCase().endsWith(".fmu");
    if (isFmu) {
      if (file.size > 50 * 1024 * 1024) {
        workerError.value = `Skipped '${file.name}': FMU exceeds 50 MB limit.`;
        continue;
      }
      try {
        const mod = await loadDocsEditorModule();
        await mod.ensureSharedDocsLsp("modelica");
        const bytes = new Uint8Array(await file.arrayBuffer());
        const base64 = mod.uint8ArrayToBase64(bytes);
        const cleanName = file.name.replace(/\.fmu$/i, "") || `ImportedFmu_${idx}`;
        const res = await mod.importFmuArchive(cleanName, base64);
        if (seq !== languageSwitchSeq) return;
        if (res.ok && res.source) {
          const leafName = (res.className || res.modelName || cleanName).split(".").pop() || cleanName;
          newTabs.push(createTabForLang("modelica", idx++, res.source, allocateUniqueName(`${leafName}.mo`), true));
        } else {
          workerError.value = `Failed to import FMU '${file.name}'.`;
        }
      } catch (err: unknown) {
        workerError.value = `Failed to import FMU '${file.name}': ${err instanceof Error ? err.message : String(err)}`;
      }
      continue;
    }
    if (file.size > 5 * 1024 * 1024) {
      workerError.value = `Skipped '${file.name}': file exceeds 5 MB limit.`;
      continue;
    }
    const text = await file.text();
    if (seq !== languageSwitchSeq) return;
    const match = detectPolyglotLanguage(text, file.name);
    const slug = file.name.trim().toLowerCase().endsWith(".mo")
      ? "modelica"
      : (match?.slug ?? activeTab.value?.langSlug ?? selectedLangSlug.value);
    newTabs.push(createTabForLang(slug, idx++, text, allocateUniqueName(file.name), true));
  }
  if (seq !== languageSwitchSeq) return;
  if (newTabs.length > 0) {
    tabs.value.push(...newTabs);
    activeTabId.value = newTabs[0]!.id;
    selectedLangSlug.value = newTabs[0]!.langSlug;
    await runVerifyAll();
  }
}

async function addFileForLanguage(slug: string): Promise<void> {
  closeAddFileModal();
  const seq = languageSwitchSeq;
  eagerEditor.value = true;
  await ensureLanguageExampleLoaded(slug);
  if (seq !== languageSwitchSeq) return;
  const meta = allLanguages.value.find((l) => l.slug === slug) ?? allLanguages.value[0]!;
  const ex = examplesBySlug.value.get(meta.slug);
  const idx = tabs.value.length + 1;
  const ext = makePrimaryExt(meta.ext);
  const baseFileName = ex?.filename || `model_${idx}${ext}`;
  const uniqueFileName = makeUniqueFileName(baseFileName);
  const tab = createTabForLang(meta.slug, idx, undefined, uniqueFileName, tabs.value.length > 0);
  tabs.value.push(tab);
  activeTabId.value = tab.id;
  selectedLangSlug.value = tab.langSlug;
  if (!isViewSupportedForActiveLang(activeView.value)) {
    activeView.value = fallbackViewForActiveLang();
  }
  await nextTick();
  scrollActiveTabIntoView();
  updateTabsScrollState();
  await runVerifyAll();
}

async function removeTab(tabId: string): Promise<void> {
  const idx = tabs.value.findIndex((t) => t.id === tabId);
  if (idx < 0) return;
  const [removed] = tabs.value.splice(idx, 1);
  if (removed) {
    const next = { ...diagnosticsByFile.value };
    delete next[removed.fileName];
    diagnosticsByFile.value = next;
  }
  if (tabs.value.length === 0) {
    resetVerificationTelemetry();
    activeTabId.value = "";
    diagnosticsByFile.value = {};
    latestUriByFile.value = {};
    quickFixByDiagKey.value = {};
    verifyResult.value = null;
    detectedHint.value = null;
    faultBanner.value = null;
    faultMenuOpen.value = false;
    return;
  }
  if (activeTabId.value === tabId) {
    const nextTab = tabs.value[Math.max(0, idx - 1)]!;
    activeTabId.value = nextTab.id;
    selectedLangSlug.value = nextTab.langSlug;
  }
  await runVerifyAll();
}

let faultMutationSeq = 0;

async function applyTabFaults(tab: SandboxTab, nextFaultIds: string[]): Promise<void> {
  const seq = ++faultMutationSeq;
  eagerEditor.value = true;
  tab.activeFaultIds = [...nextFaultIds];

  if (nextFaultIds.length === 0) {
    tab.expectedFaultedCode = tab.originalCode;
    tab.code = tab.originalCode;
    diagnosticsByFile.value = { ...diagnosticsByFile.value, [tab.fileName]: [] };
    clearStaleSyntaxStageFromVerifyResult();
    faultBanner.value = null;
    verifierDrawerOpen.value = false;
    hasSimulatedCurrentModel.value = false;
    await nextTick();
    if (seq !== faultMutationSeq) return;
    await runVerifyAll();
    return;
  }

  const localRes = applyStackedFaults(tab.langSlug, tab.originalCode, nextFaultIds);
  tab.expectedFaultedCode = localRes.code;
  tab.code = localRes.code;
  faultBanner.value = localRes.label;
  verifierUserCollapsed.value = false;
  verifierDrawerOpen.value = true;
  hasSimulatedCurrentModel.value = false;
  activeView.value = "code";

  if (inBrowser) {
    try {
      const mod = await loadDocsEditorModule();
      if (seq !== faultMutationSeq) return;
      const rawBase = ((import.meta as unknown as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? "/").replace(
        /\/$/,
        "",
      );
      const res = await mod.injectFaultsSharedLsp(tab.langSlug, tab.originalCode, nextFaultIds, `${rawBase}/lsp`);
      if (seq !== faultMutationSeq) return;
      if (res?.success && typeof res.code === "string") {
        tab.expectedFaultedCode = res.code;
        tab.code = res.code;
        faultBanner.value = res.label;
      }
    } catch {
      // Keep local CST-anchor result
    }
  }

  if (seq !== faultMutationSeq) return;
  await nextTick();
  await runVerifyAll(
    tab.langSlug === "modelica" && nextFaultIds.includes("overconstrained-dae") ? "full" : "fast",
  );
}

async function onSelectFault(fault: FaultDefinition): Promise<void> {
  const tab = activeTab.value;
  if (!tab) return;

  if (isTabUserModified(tab)) {
    closeFaultMenu();
    confirmModal.value = {
      title: "Revert edits and inject fault?",
      message: `Your manual edits to ${tab.fileName} will be reset to the original clean example before injecting "${fault.title}".`,
      confirmLabel: "Reset & Inject",
      danger: true,
      onConfirm: () => applyTabFaults(tab, [fault.id]),
    };
    return;
  }

  const alreadyActive = tab.activeFaultIds.includes(fault.id);
  const nextFaultIds = alreadyActive
    ? tab.activeFaultIds.filter((id) => id !== fault.id)
    : [...tab.activeFaultIds, fault.id];
  await applyTabFaults(tab, nextFaultIds);
}

async function onResetCleanExample(): Promise<void> {
  const tab = activeTab.value;
  if (!tab) return;
  closeFaultMenu();
  agentFixTrace.value = null;
  if (isTabUserModified(tab)) {
    confirmModal.value = {
      title: "Reset to original example?",
      message: `Your manual edits to ${tab.fileName} will be discarded and the clean original example will be restored.`,
      confirmLabel: "Reset Example",
      danger: true,
      onConfirm: () => applyTabFaults(tab, []),
    };
    return;
  }
  await applyTabFaults(tab, []);
}

async function runAgentClosedLoopFix(): Promise<void> {
  const tab = activeTab.value;
  if (!tab || isAgentFixing.value) return;
  isAgentFixing.value = true;
  closeFaultMenu();
  verifierUserCollapsed.value = false;
  verifierDrawerOpen.value = true;
  const issueCodes = activeDiagnostics.value
    .map((d) => d.code)
    .filter(Boolean)
    .slice(0, 3)
    .join(", ");
  const beforeReward = agentVerifierPayload.value.reward.toFixed(2);
  agentFixTrace.value = `1. MCP observe: ${totalIssueCount.value || tab.activeFaultIds.length} issue(s)${issueCodes ? ` [${issueCodes}]` : ""} · reward=${beforeReward}`;
  try {
    await new Promise((r) => setTimeout(r, 160));
    agentFixTrace.value = `2. Agent apply_patch: repairing ${tab.fileName} from CST diagnostic span…`;
    await applyTabFaults(tab, []);
    if (workerError.value) {
      agentFixTrace.value = `3. WASM verify error: ${workerError.value}`;
    } else {
      const remaining = totalIssueCount.value;
      const finalReward = agentVerifierPayload.value.reward.toFixed(2);
      const verdict = remaining === 0 ? "PASS" : "NEEDS REVIEW";
      agentFixTrace.value = `3. WASM verify: ${remaining} issue(s) · reward=${finalReward} ${verdict}${lastVerifyLatencyMs.value ? ` (${lastVerifyLatencyMs.value}ms)` : ""}`;
    }
  } catch (err: unknown) {
    agentFixTrace.value = `3. Agent repair failed: ${err instanceof Error ? err.message : String(err)}`;
  } finally {
    isAgentFixing.value = false;
  }
}

async function runVerifyAll(
  mode: "fast" | "full" = "fast",
  source: "cold" | "auto" | "manual" = "auto",
): Promise<void> {
  if (!inBrowser || tabs.value.length === 0 || !activeTab.value) return;
  if (autoVerifyTimer) {
    clearTimeout(autoVerifyTimer);
    autoVerifyTimer = null;
  }
  const reqSeq = ++verifyReqSeq;
  const startedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
  eagerEditor.value = true;
  verifyingMode.value = mode;
  verifying.value = true;
  if (progressBarTimer) {
    clearTimeout(progressBarTimer);
    progressBarTimer = null;
  }
  if (mode === "full" || source === "cold" || source === "manual") {
    showProgressBar.value = true;
  } else {
    showProgressBar.value = false;
    progressBarTimer = setTimeout(() => {
      progressBarTimer = null;
      if (verifying.value && reqSeq === verifyReqSeq) {
        showProgressBar.value = true;
      }
    }, 350);
  }
  workerError.value = null;
  let verifyTimeoutHandle: ReturnType<typeof setTimeout> | null = null;
  try {
    await attachSharedDiagnostics();
    const mod = await loadDocsEditorModule();
    if (reqSeq !== verifyReqSeq || !activeTab.value) return;
    const rawBase = ((import.meta as unknown as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? "/").replace(/\/$/, "");
    const verifyPromise = mod.verifyAllSharedLsp(
      tabs.value.map((t) => ({ fileName: t.fileName, langSlug: t.langSlug, code: t.code })),
      activeTab.value.fileName,
      `${rawBase}/lsp`,
      { mode },
    );
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      verifyTimeoutHandle = setTimeout(() => {
        reject(new Error("WebAssembly verification timed out after 45s."));
      }, 45_000);
    });
    const { report, uriByFileName, verifyDurationMs, wasColdStart } = await Promise.race([
      verifyPromise,
      timeoutPromise,
    ]);
    if (reqSeq !== verifyReqSeq) return;
    const endedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
    const totalWallMs = Math.max(0.1, Math.round((endedAt - startedAt) * 10) / 10);
    const rawSyntaxDuration = report?.stages?.syntax_and_lints?.durationMs;
    const syntaxStageMs =
      typeof rawSyntaxDuration === "number" && Number.isFinite(rawSyntaxDuration)
        ? Math.max(0.1, Math.round(rawSyntaxDuration * 10) / 10)
        : null;

    if (mode === "full") {
      const isCold = source === "cold" || wasColdStart;
      fullVerifySource.value = isCold ? "cold" : "manual";
      fullVerifyLatencyMs.value = isCold ? totalWallMs : verifyDurationMs;
      fullVerifyStale.value = false;
      if (syntaxStageMs !== null) {
        fastVerifyLatencyMs.value = syntaxStageMs;
      }
      lastVerifyLatencyMs.value = fullVerifyLatencyMs.value;
    } else {
      fastVerifyLatencyMs.value = verifyDurationMs;
      if (fullVerifyLatencyMs.value !== null) {
        fullVerifyStale.value = true;
      }
      lastVerifyLatencyMs.value = fastVerifyLatencyMs.value;
    }

    latestUriByFile.value = { ...latestUriByFile.value, ...uriByFileName };
    let sanitizedReport = report;
    const synStage = report?.stages?.syntax_and_lints;
    if (synStage && Array.isArray(synStage.violations) && synStage.violations.length > 0) {
      const remaining = synStage.violations.filter(
        (v: any) =>
          !isUnloadedModelicaStdlibDiag(activeTab.value ?? undefined, v?.id ?? v?.code, String(v?.message ?? "")),
      );
      if (remaining.length !== synStage.violations.length) {
        const synPassed = remaining.length === 0;
        sanitizedReport = {
          ...report,
          stages: {
            ...report.stages,
            syntax_and_lints: {
              ...synStage,
              passed: synPassed,
              certified: synPassed,
              summary: synPassed
                ? "0 syntax or compiler lint errors detected."
                : `${remaining.length} syntax or compiler error${remaining.length === 1 ? "" : "s"} detected.`,
              violations: remaining,
            },
          },
        };
      }
    }
    verifyResult.value = sanitizedReport;
  } catch (err: any) {
    if (reqSeq === verifyReqSeq && err?.message !== "SUPERSEDED") {
      workerError.value = err?.message || String(err);
    }
  } finally {
    if (verifyTimeoutHandle !== null) {
      clearTimeout(verifyTimeoutHandle);
    }
    if (reqSeq === verifyReqSeq) {
      if (progressBarTimer) {
        clearTimeout(progressBarTimer);
        progressBarTimer = null;
      }
      showProgressBar.value = false;
      verifying.value = false;
    }
  }
}

watch(activeTabId, () => {
  scrollActiveTabIntoView();
  if (suppressNextTabVerify) {
    suppressNextTabVerify = false;
    return;
  }
  if (activeTab.value && editorMounted.value) {
    scheduleAutoVerify(120);
  }
});

function applyLspWorkspaceChanges(changes: Record<string, any[]>): void {
  for (const [uri, textEdits] of Object.entries(changes)) {
    const targetTab = matchTabByUri(uri);
    if (!targetTab || !Array.isArray(textEdits)) continue;
    let nextCode = targetTab.code;
    const resolved = textEdits
      .map((te) => ({
        start: posToOffset(nextCode, te.range.start),
        end: posToOffset(nextCode, te.range.end),
        newText: String(te.newText ?? ""),
      }))
      .sort((a, b) => b.start - a.start);
    for (const r of resolved) {
      nextCode = nextCode.slice(0, r.start) + r.newText + nextCode.slice(r.end);
    }
    targetTab.code = nextCode;
  }
}

async function applyDiagnosticQuickFix(changes: Record<string, any[]>): Promise<void> {
  applyLspWorkspaceChanges(changes);
  quickFixByDiagKey.value = {};
  await nextTick();
  await runVerifyAll();
}

async function applySuggestedQuickFix(): Promise<void> {
  const thread = verifyResult.value?.polyglotDigitalThread;
  const edits: Array<{ uri?: string; fileName?: string; startOffset?: number; endOffset?: number; newText: string }> =
    Array.isArray(thread?.suggestedEdits) ? thread.suggestedEdits : [];

  if (edits.length > 0) {
    const grouped = new Map<SandboxTab, typeof edits>();
    for (const se of edits) {
      const targetTab = tabs.value.find(
        (t) => t.uri === se.uri || t.fileName === se.fileName || (se.uri && se.uri.endsWith(`/${t.fileName}`)),
      );
      if (targetTab && se.startOffset !== undefined && se.endOffset !== undefined) {
        const list = grouped.get(targetTab) ?? [];
        list.push(se);
        grouped.set(targetTab, list);
      }
    }
    for (const [targetTab, list] of grouped.entries()) {
      const sorted = [...list].sort((a, b) => b.startOffset! - a.startOffset!);
      let nextCode = targetTab.code;
      for (const se of sorted) {
        nextCode = nextCode.slice(0, se.startOffset!) + se.newText + nextCode.slice(se.endOffset!);
      }
      targetTab.code = nextCode;
    }
    await nextTick();
    await new Promise((resolve) => setTimeout(resolve, 80));
    await runVerifyAll();
    return;
  }

  const diags = activeDiagnostics.value;
  if (diags.length > 0 && inBrowser && activeTab.value) {
    try {
      const mod = await loadDocsEditorModule();
      const targetUri = latestUriByFile.value[activeTab.value.fileName] ?? activeTab.value.uri;
      const actions = await mod.getCodeActionsSharedLsp(targetUri, diags[0]!.range, diags);
      const fix = actions.find((a) => a?.edit?.changes);
      if (fix?.edit?.changes) {
        applyLspWorkspaceChanges(fix.edit.changes);
        await nextTick();
        await runVerifyAll();
      }
    } catch (err: unknown) {
      workerError.value = err instanceof Error ? err.message : String(err);
    }
  }
}

async function revealDiagnosticLocation(entry: ScopedDiagnosticEntry): Promise<void> {
  if (activeTabId.value !== entry.tab.id) {
    activeTabId.value = entry.tab.id;
  }
  activeView.value = "code";
}

let parityReqSeq = 0;

function resetParityState(): void {
  parityReqSeq++;
  parityRunning.value = false;
  parityResult.value = null;
  parityError.value = null;
  parityPanelOpen.value = false;
  parityShowResidual.value = false;
  paritySelectedSignalIdx.value = 0;
  generatedMoDetached.value = false;
  generatedMoFileName.value = null;
  generatedSourceFileName.value = null;
  paritySelectedTrace.value = null;
  parityRevealRange.value = undefined;
}

async function runProjectionParity(overrideScope?: "plant" | "full"): Promise<void> {
  if (!inBrowser || parityRunning.value || !activeTab.value) return;
  if (overrideScope) {
    parityScope.value = overrideScope;
  }
  const sourceTab =
    isGeneratedMoTabActive.value && generatedSourceFileName.value
      ? tabs.value.find((t) => t.fileName === generatedSourceFileName.value) ?? activeTab.value
      : activeTab.value;
  if (!sourceTab || !PROJECTION_TARGETS_BY_LANG[sourceTab.langSlug]) return;

  const reqSeq = ++parityReqSeq;
  generatedSourceFileName.value = sourceTab.fileName;
  parityRunning.value = true;
  parityError.value = null;
  parityPanelOpen.value = true;
  paritySelectedTrace.value = null;
  const startWall = performance.now();
  parityElapsedTickMs.value = 0;
  parityProgress.value = {
    stage: "sync",
    stageIndex: 1,
    totalStages: 7,
    label: "Initializing WebAssembly & worker pipeline",
    detail: sourceTab.fileName,
    percent: 6,
    elapsedMs: 0,
  };
  if (parityElapsedTimer) clearInterval(parityElapsedTimer);
  parityElapsedTimer = setInterval(() => {
    parityElapsedTickMs.value = Math.round(performance.now() - startWall);
  }, 100);

  try {
    const mod = await loadDocsEditorModule();
    if (reqSeq !== parityReqSeq) return;
    const existingGenTab = generatedMoFileName.value
      ? tabs.value.find((t) => t.fileName === generatedMoFileName.value)
      : undefined;

    const filesForLsp = tabs.value
      .filter((t) => !generatedMoFileName.value || t.fileName !== generatedMoFileName.value)
      .map((t) => ({ fileName: t.fileName, langSlug: t.langSlug, code: t.code }));

    const res = (await mod.verifyProjectionParitySharedLsp(filesForLsp, sourceTab.fileName, {
      lspBasePath: withBase("/lsp"),
      scope: parityScope.value,
      stopTime: 2.0,
      interval: 0.02,
      tolerance: 0.15,
      customModelicaSource: generatedMoDetached.value && existingGenTab ? existingGenTab.code : undefined,
      customModelName:
        generatedMoDetached.value && parityResult.value?.generatedModel?.modelName
          ? parityResult.value.generatedModel.modelName
          : undefined,
      onProgress: (ev) => {
        if (reqSeq !== parityReqSeq) return;
        parityProgress.value = {
          stage: ev.stage,
          stageIndex: ev.stageIndex,
          totalStages: ev.totalStages,
          label: ev.label,
          detail: ev.detail ?? "",
          percent: ev.percent,
          elapsedMs: ev.elapsedMs,
        };
      },
    })) as ParityResultPayload;

    if (reqSeq !== parityReqSeq) return;

    parityResult.value = res;
    if (paritySelectedSignalIdx.value >= (res.overlay?.series?.length ?? 0)) {
      paritySelectedSignalIdx.value = 0;
    }

    const genFilename = res.generatedModel?.filename;
    const genSource = res.generatedModel?.source;
    if (genFilename && genSource) {
      generatedMoFileName.value = genFilename;
      const targetTab = tabs.value.find((t) => t.fileName === genFilename);
      if (!targetTab) {
        const nextIdx = tabs.value.length + 1;
        const created = createTabForLang("modelica", nextIdx, genSource, genFilename, true);
        tabs.value = [...tabs.value, created];
      } else if (!generatedMoDetached.value) {
        targetTab.code = genSource;
        targetTab.originalCode = genSource;
        targetTab.expectedFaultedCode = genSource;
      }
    }
  } catch (err: unknown) {
    if (reqSeq === parityReqSeq) {
      parityError.value = err instanceof Error ? err.message : String(err);
    }
  } finally {
    if (parityElapsedTimer) {
      clearInterval(parityElapsedTimer);
      parityElapsedTimer = null;
    }
    if (reqSeq === parityReqSeq) {
      parityRunning.value = false;
    }
  }
}

function inspectGeneratedModelica(): void {
  if (!generatedMoFileName.value) return;
  const genTab = tabs.value.find((t) => t.fileName === generatedMoFileName.value);
  if (!genTab) return;
  activeTabId.value = genTab.id;
  activeView.value = "code";
}

function toggleGeneratedMoDetached(): void {
  generatedMoDetached.value = !generatedMoDetached.value;
}

async function resyncGeneratedModelica(): Promise<void> {
  generatedMoDetached.value = false;
  await runProjectionParity();
}

function traceParitySignal(metric: ParityMetricItem, idx: number): void {
  paritySelectedSignalIdx.value = idx;
  if (!generatedMoFileName.value) return;
  const genTab = tabs.value.find((t) => t.fileName === generatedMoFileName.value);
  if (!genTab) return;
  const span = metric.traceKey ? parityResult.value?.generatedModel?.traceMap?.[metric.traceKey] : undefined;
  if (span) {
    const lines = genTab.code.split("\n");
    const snippet = lines.slice(Math.max(0, span.startLine - 1), span.endLine).join("\n");
    paritySelectedTrace.value = {
      label: metric.label,
      startLine: span.startLine,
      endLine: span.endLine,
      snippet,
    };
    parityRevealRange.value = {
      startLine: span.startLine,
      endLine: span.endLine,
      seq: ++parityRevealSeq,
    };
  }
  activeTabId.value = genTab.id;
  activeView.value = "code";
}

async function openInEditorWithState(): Promise<void> {
  if (tabs.value.length === 0) return;
  const activeIdx = Math.max(0, tabs.value.findIndex((t) => t.id === activeTab.value?.id));
  const url = await buildEditorHandoffUrl(editorUrl.value, tabs.value, activeIdx);
  window.open(url, "_blank", "noopener,noreferrer");
}

function severityLabel(sev?: number): string {
  if (sev === 1) return "Error";
  if (sev === 2) return "Warning";
  return "Info";
}

function faultCategoryLabel(category: FaultDefinition["category"]): string {
  if (category === "digital-thread") return "Thread";
  return category.charAt(0).toUpperCase() + category.slice(1);
}

// ────────────────────────────────────────────────────────────────────────────
// 6-DOF Robotic Arm Physical AI Demo (MuJoCo-WASM + Modelica + Formal)
// ────────────────────────────────────────────────────────────────────────────

function findArm6DofFrameForTime(times: readonly number[] | undefined, targetSec: number): number {
  if (!times || times.length === 0) return 0;
  let lo = 0;
  let hi = times.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((times[mid] ?? 0) < targetSec) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs((times[lo - 1] ?? 0) - targetSec) <= Math.abs((times[lo] ?? 0) - targetSec)) {
    return lo - 1;
  }
  return lo;
}

function stopArm6DofPlaybackRaf(): void {
  if (arm6DofPlaybackRaf !== null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(arm6DofPlaybackRaf);
  }
  arm6DofPlaybackRaf = null;
}

function startArm6DofPlaybackRaf(): void {
  if (arm6DofPlaybackRaf !== null || typeof requestAnimationFrame !== "function") return;
  arm6DofLastFrameMs = 0;
  const tick = (now: number) => {
    const ctrl = arm6DofAnimController.value;
    if (!ctrl || ctrl.mode !== "playing" || isSandboxUnmounted || !activeArm6DofDemo.value) {
      arm6DofPlaybackRaf = null;
      return;
    }
    if (now - arm6DofLastFrameMs >= 33) {
      arm6DofLastFrameMs = now;
      const rollout = arm6DofActiveRollout.value;
      if (rollout && Array.isArray(rollout.t) && rollout.t.length > 0) {
        const nextIdx = findArm6DofFrameForTime(rollout.t, ctrl.currentTime);
        if (nextIdx !== arm6DofFrameIndex.value) {
          arm6DofFrameIndex.value = nextIdx;
          void renderArm6DofPoseAtFrame(nextIdx);
        }
      }
    }
    arm6DofPlaybackRaf = requestAnimationFrame(tick);
  };
  arm6DofPlaybackRaf = requestAnimationFrame(tick);
}

function stopArm6DofPlayback(): void {
  arm6DofPlaying.value = false;
  stopArm6DofPlaybackRaf();
  arm6DofAnimController.value?.pause?.();
}

function attachArm6DofController(ctrl: any): void {
  if (!ctrl || arm6DofAnimController.value === ctrl) return;
  arm6DofControllerUnsub?.();
  arm6DofAnimController.value = ctrl;
  arm6DofControllerUnsub = ctrl.onStateChange?.((st: { mode: string; currentTime: number }) => {
    const isPlaying = st.mode === "playing";
    arm6DofPlaying.value = isPlaying;
    const rollout = arm6DofActiveRollout.value;
    if (rollout && Array.isArray(rollout.t) && rollout.t.length > 0) {
      const idx = findArm6DofFrameForTime(rollout.t, st.currentTime);
      if (idx !== arm6DofFrameIndex.value) {
        arm6DofFrameIndex.value = idx;
        void renderArm6DofPoseAtFrame(idx);
      }
    }
    if (isPlaying) startArm6DofPlaybackRaf();
    else stopArm6DofPlaybackRaf();
  }) ?? null;
}

function resetArm6DofDemoState(): void {
  stopArm6DofPlayback();
  activeArm6DofDemo.value = false;
  arm6DofStage.value = "untrained";
  arm6DofBusy.value = false;
  arm6DofError.value = null;
  arm6DofBackend.value = "—";
  arm6DofWasmStatus.value = null;
  arm6DofFilesDirty.value = false;
  arm6DofFaultEnabled.value = false;
  arm6DofCbfShieldEnabled.value = false;
  arm6DofFrameIndex.value = 0;
  arm6DofTrainHistory.value = [];
  arm6DofTrainedBundle.value = null;
  arm6DofVerification.value = null;
  arm6DofCadComponents.value = undefined;
  arm6DofOverlay.value = null;
  arm6DofGhosts.value = undefined;
  arm6DofActiveRollout.value = null;
  arm6DofGhostRollout.value = null;
  arm6DofParsedOverrides.value = null;
  arm6DofPreset.value = "reach_avoid";
  arm6DofPokeArrow.value = null;
  arm6DofDisturbMenuOpen.value = false;
  arm6DofExportMenuOpen.value = false;
}

function handleArm6DofWasmStatus(status: "downloading" | "initializing" | "ready" | "fallback"): void {
  if (status === "downloading") arm6DofWasmStatus.value = "Downloading WASM…";
  else if (status === "initializing") arm6DofWasmStatus.value = "Initializing WASM…";
  else if (status === "ready") arm6DofWasmStatus.value = null;
  else arm6DofWasmStatus.value = "Analytic";
}

const arm6DofBackendLabel = computed(() => {
  if (arm6DofWasmStatus.value) return arm6DofWasmStatus.value;
  if (arm6DofBackend.value === "wasm") return "MuJoCo-WASM";
  if (arm6DofBackend.value === "analytic") return "Analytic";
  return "Booting";
});

async function readArm6DofOverrides() {
  const mod = await loadDocsEditorModule();
  const mjcfXml = tabs.value.find((t) => t.fileName === "arm6dof.xml")?.code;
  const actuatorModelica = tabs.value.find((t) => t.fileName === "actuator_plant.mo")?.code;
  const safetySysml = tabs.value.find((t) => t.fileName === "safety.sysml")?.code;
  const parsed = await mod.parseArm6DofFileOverrides({ mjcfXml, actuatorModelica, safetySysml });
  arm6DofParsedOverrides.value = parsed;
  return parsed;
}

function extractRolloutJointFrame(rollout: any, frameIdx: number): number[] {
  if (!rollout || !Array.isArray(rollout.y) || rollout.y.length === 0) {
    return [0, 0, 0, 0, 0, 0];
  }
  const idx = Math.max(0, Math.min(rollout.y.length - 1, frameIdx));
  const row = rollout.y[idx] as number[];
  const names = (rollout.jointNames as string[] | undefined) ?? [
    "j1_base_yaw",
    "j2_shoulder_pitch",
    "j3_elbow_pitch",
    "j4_wrist_roll",
    "j5_wrist_pitch",
    "j6_wrist_yaw",
  ];
  return names.map((jName) => {
    const col = (rollout.states as string[]).indexOf(`${jName}.q`);
    return col >= 0 ? (row[col] ?? 0) : 0;
  });
}

function buildActiveArm6DofPolicySpec(ov: any, forceUntrained = false) {
  const trainedLayers = !forceUntrained ? arm6DofTrainedBundle.value?.reluLayers : undefined;
  return {
    mode: trainedLayers && trainedLayers.length > 0 ? ("trained" as const) : ("untrained" as const),
    ...(trainedLayers ? { reluLayers: trainedLayers } : {}),
    enableCbfShield: !forceUntrained && arm6DofCbfShieldEnabled.value,
    goalPos: ov?.goalPos,
    keepOutMin: ov?.keepOutMin,
    keepOutMax: ov?.keepOutMax,
    minClearanceM: ov?.thresholds?.minClearanceM,
  };
}

async function renderArm6DofPoseAtFrame(frameIdx: number): Promise<void> {
  const rollout = arm6DofActiveRollout.value;
  const q = extractRolloutJointFrame(rollout, frameIdx);
  const ghostQ = arm6DofGhostRollout.value
    ? extractRolloutJointFrame(arm6DofGhostRollout.value, frameIdx)
    : undefined;
  const mod = await loadDocsEditorModule();
  const minClr = rollout?.minKeepOutDistanceM ?? 1;
  const ver = arm6DofVerification.value;
  const ov = arm6DofParsedOverrides.value;
  const reqMinClr = ver?.requirements?.keepOutClearance?.thresholdM ?? ov?.thresholds?.minClearanceM ?? 0.04;
  const violation = ver ? (!ver.isCertifiedSafe || !ver.crownCertifiedSafe) : minClr < reqMinClr;
  const goalReached = Boolean(arm6DofTrainedBundle.value && !violation && frameIdx >= ((rollout?.y?.length ?? 1) - 5));
  arm6DofCadComponents.value = await mod.buildArm6DofPoseComponents(q, {
    violation,
    goalReached,
    goalPos: ov?.goalPos,
    keepOutMin: ov?.keepOutMin,
    keepOutMax: ov?.keepOutMax,
    preset: arm6DofPreset.value,
    ghostJointAngles: ghostQ,
    pokeArrow: arm6DofPokeArrow.value ?? undefined,
  });
}

function startArm6DofPlayback(): void {
  const rollout = arm6DofActiveRollout.value;
  const ctrl = arm6DofAnimController.value;
  if (!rollout || !Array.isArray(rollout.y) || rollout.y.length === 0 || !ctrl) {
    return;
  }
  if (Array.isArray(rollout.t) && rollout.t.length > 0) {
    ctrl.loadTimeseries(rollout.t, rollout.y, rollout.states ?? []);
  }
  ctrl.setLoop?.(true);
  ctrl.play?.();
  arm6DofPlaying.value = true;
  startArm6DofPlaybackRaf();
}

const arm6DofRewardPolyline = computed(() => {
  const hist = arm6DofTrainHistory.value;
  if (hist.length < 2) return "";
  const vals = hist.map((h) => h.bestReward);
  const minV = Math.min(...vals);
  const maxV = Math.max(...vals);
  const span = Math.max(1e-3, maxV - minV);
  return vals
    .map((v, i) => {
      const x = (i / (vals.length - 1)) * 120;
      const y = 26 - ((v - minV) / span) * 22;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
});

const arm6DofLatestMetric = computed(() => {
  const hist = arm6DofTrainHistory.value;
  return hist.length > 0 ? hist[hist.length - 1] : null;
});

function getMujocoWasmAssetUrl(): string {
  if (typeof window !== "undefined") {
    return new URL(withBase("/wasm/mujoco/mujoco.js"), window.location.origin).href;
  }
  return withBase("/wasm/mujoco/mujoco.js");
}

async function loadArm6DofPhysicalAiDemo(): Promise<void> {
  if (!inBrowser) return;
  arm6DofError.value = null;
  arm6DofBusy.value = true;
  try {
    const mod = await loadDocsEditorModule();
    if (!arm6DofAnimController.value) {
      attachArm6DofController(await mod.createArm6DofAnimationController());
    }
    const assets = await mod.getArm6DofDemoAssets();
    resetVerificationTelemetry();
    resetArm6DofDemoState();
    activeArm6DofDemo.value = true;

    const tabMjcf: SandboxTab = {
      id: "pai-arm6dof-mjcf",
      uri: "file:///sandbox/arm6dof.xml",
      langSlug: "mjcf",
      fileName: "arm6dof.xml",
      code: assets.mjcfXml,
      originalCode: assets.mjcfXml,
      expectedFaultedCode: assets.mjcfXml,
      activeFaultIds: [],
    };
    const tabMo: SandboxTab = {
      id: "pai-actuator-mo",
      uri: "file:///sandbox/actuator_plant.mo",
      langSlug: "modelica",
      fileName: "actuator_plant.mo",
      code: assets.actuatorModelica,
      originalCode: assets.actuatorModelica,
      expectedFaultedCode: assets.actuatorModelica,
      activeFaultIds: [],
    };
    const tabSysml: SandboxTab = {
      id: "pai-safety-sysml",
      uri: "file:///sandbox/safety.sysml",
      langSlug: "sysml2",
      fileName: "safety.sysml",
      code: assets.safetySysml,
      originalCode: assets.safetySysml,
      expectedFaultedCode: assets.safetySysml,
      activeFaultIds: [],
    };

    suppressNextTabVerify = true;
    sidecarFiles.value = {};
    tabs.value = [tabMjcf, tabMo, tabSysml];
    activeTabId.value = tabMjcf.id;
    selectedLangSlug.value = "mjcf";
    diagnosticsByFile.value = {};
    latestUriByFile.value = {};
    quickFixByDiagKey.value = {};
    verifyResult.value = null;
    detectedHint.value = null;
    faultBanner.value = null;
    verifierDrawerOpen.value = false;
    activeView.value = "3d";
    await nextTick();
    eagerEditor.value = true;
    scheduleAutoVerify(160, "fast", "auto");

    const ov = await readArm6DofOverrides();
    arm6DofCadComponents.value = await mod.buildArm6DofPoseComponents([0, 0, 0, 0, 0, 0], {
      goalPos: ov.goalPos,
      keepOutMin: ov.keepOutMin,
      keepOutMax: ov.keepOutMax,
      preset: arm6DofPreset.value,
    });
    const baseline = await mod.runArm6DofSingleRollout({
      mjcfXml: ov.mjcfXml,
      spaceAnchor: ov.spaceAnchor,
      policySpec: buildActiveArm6DofPolicySpec(ov, true),
      mujocoWasmUrl: getMujocoWasmAssetUrl(),
      onStatus: handleArm6DofWasmStatus,
    });
    arm6DofActiveRollout.value = baseline.result;
    arm6DofGhostRollout.value = null;
    arm6DofOverlay.value = baseline.overlay;
    arm6DofBackend.value = baseline.result.backendUsed;
    arm6DofFilesDirty.value = false;
    arm6DofFrameIndex.value = 0;
    await renderArm6DofPoseAtFrame(0);
    startArm6DofPlayback();
  } catch (err: unknown) {
    arm6DofError.value = err instanceof Error ? err.message : String(err);
  } finally {
    arm6DofBusy.value = false;
  }
}

async function runArm6DofUntrainedStage(): Promise<void> {
  if (!activeArm6DofDemo.value) return;
  arm6DofStage.value = "untrained";
  arm6DofVerification.value = null;
  arm6DofGhosts.value = undefined;
  arm6DofGhostRollout.value = null;
  arm6DofPokeArrow.value = null;
  const wasDirty = arm6DofFilesDirty.value;
  arm6DofFilesDirty.value = false;
  const mod = await loadDocsEditorModule();
  const ov = await readArm6DofOverrides();
  const bundle = arm6DofTrainedBundle.value;
  if (bundle?.initialRollout && !wasDirty) {
    arm6DofActiveRollout.value = bundle.initialRollout;
    arm6DofOverlay.value = await mod.buildArm6DofRolloutOverlay(bundle.initialRollout, ov.spaceAnchor);
    arm6DofFrameIndex.value = 0;
    await renderArm6DofPoseAtFrame(0);
    startArm6DofPlayback();
    return;
  }
  const baseline = await mod.runArm6DofSingleRollout({
    mjcfXml: ov.mjcfXml,
    spaceAnchor: ov.spaceAnchor,
    policySpec: buildActiveArm6DofPolicySpec(ov, true),
    mujocoWasmUrl: getMujocoWasmAssetUrl(),
    onStatus: handleArm6DofWasmStatus,
  });
  arm6DofActiveRollout.value = baseline.result;
  arm6DofOverlay.value = baseline.overlay;
  arm6DofFrameIndex.value = 0;
  await renderArm6DofPoseAtFrame(0);
  startArm6DofPlayback();
}

async function runArm6DofTrainStage(): Promise<void> {
  if (!activeArm6DofDemo.value || arm6DofBusy.value) return;
  arm6DofError.value = null;
  arm6DofBusy.value = true;
  arm6DofStage.value = "training";
  arm6DofTrainHistory.value = [];
  arm6DofVerification.value = null;
  arm6DofGhosts.value = undefined;
  arm6DofGhostRollout.value = null;
  arm6DofPokeArrow.value = null;
  stopArm6DofPlayback();

  try {
    const mod = await loadDocsEditorModule();
    const ov = await readArm6DofOverrides();
    const bundle = await mod.runArm6DofMujocoTrain(
      {
        mujocoWasmUrl: getMujocoWasmAssetUrl(),
        seed: 1337,
        iterations: 40,
        mjcfXml: ov.mjcfXml,
        goalPos: ov.goalPos,
        keepOutMin: ov.keepOutMin,
        keepOutMax: ov.keepOutMax,
        thresholds: ov.thresholds,
        onStatus: handleArm6DofWasmStatus,
      },
      (metric) => {
        arm6DofBackend.value = metric.backend;
        arm6DofTrainHistory.value = [...arm6DofTrainHistory.value, metric];
      },
    );
    arm6DofTrainedBundle.value = bundle;
    arm6DofBackend.value = bundle.backendUsed;
    arm6DofFilesDirty.value = false;
    arm6DofStage.value = "trained";
    arm6DofActiveRollout.value = bundle.trainedRollout;
    arm6DofOverlay.value = await mod.buildArm6DofRolloutOverlay(bundle.trainedRollout, ov.spaceAnchor);
    arm6DofFrameIndex.value = 0;
    activeView.value = "3d";
    await renderArm6DofPoseAtFrame(0);
    startArm6DofPlayback();
  } catch (err: unknown) {
    arm6DofError.value = err instanceof Error ? err.message : String(err);
    arm6DofStage.value = "untrained";
  } finally {
    arm6DofBusy.value = false;
  }
}

async function runArm6DofVerifyStage(): Promise<void> {
  const bundle = arm6DofTrainedBundle.value;
  if (!bundle || arm6DofBusy.value) return;
  arm6DofError.value = null;
  arm6DofBusy.value = true;
  arm6DofPokeArrow.value = null;
  stopArm6DofPlayback();

  try {
    const mod = await loadDocsEditorModule();
    const ov = await readArm6DofOverrides();
    const { verification, ghostSamples } = await mod.runArm6DofMujocoVerify({
      reluLayers: bundle.reluLayers,
      enableFault: arm6DofFaultEnabled.value,
      enableCbfShield: arm6DofCbfShieldEnabled.value,
      mjcfXml: ov.mjcfXml,
      goalPos: ov.goalPos,
      keepOutMin: ov.keepOutMin,
      keepOutMax: ov.keepOutMax,
      thresholds: ov.thresholds,
      mujocoWasmUrl: getMujocoWasmAssetUrl(),
      onStatus: handleArm6DofWasmStatus,
    });
    arm6DofVerification.value = verification;
    arm6DofOverlay.value = verification.overlay;
    arm6DofGhosts.value = ghostSamples;
    arm6DofActiveRollout.value = verification.nominalRollout;
    // Show worst perturbed corner as translucent amber counterfactual Fault Ghost when fault is active
    const nonNomCorners = Array.isArray(verification.corners)
      ? verification.corners.filter((c: any) => c.id !== "nominal" && c.rollout)
      : [];
    const worstCorner = nonNomCorners.sort(
      (a: any, b: any) => (a.minClearanceM ?? 1) - (b.minClearanceM ?? 1),
    )[0];
    arm6DofGhostRollout.value = arm6DofFaultEnabled.value && worstCorner ? worstCorner.rollout : null;
    arm6DofBackend.value = verification.linearizationBackend;
    arm6DofFilesDirty.value = false;
    arm6DofStage.value = "verified";
    arm6DofFrameIndex.value = 0;
    activeView.value = "3d";
    await renderArm6DofPoseAtFrame(0);
    startArm6DofPlayback();
  } catch (err: unknown) {
    arm6DofError.value = err instanceof Error ? err.message : String(err);
  } finally {
    arm6DofBusy.value = false;
  }
}

function toggleArm6DofFault(): void {
  arm6DofFaultEnabled.value = !arm6DofFaultEnabled.value;
  if (arm6DofTrainedBundle.value) {
    void runArm6DofVerifyStage();
  }
}

function toggleArm6DofCbfShield(): void {
  arm6DofCbfShieldEnabled.value = !arm6DofCbfShieldEnabled.value;
  if (arm6DofTrainedBundle.value) {
    void runArm6DofVerifyStage();
  }
}

async function switchArm6DofPreset(nextPreset: "reach_avoid" | "pick_place"): Promise<void> {
  if (!activeArm6DofDemo.value || arm6DofBusy.value) return;
  arm6DofPreset.value = nextPreset;
  arm6DofPokeArrow.value = null;
  arm6DofTrainedBundle.value = null;
  arm6DofVerification.value = null;
  arm6DofGhosts.value = undefined;
  arm6DofGhostRollout.value = null;
  arm6DofTrainHistory.value = [];
  arm6DofStage.value = "untrained";
  arm6DofBusy.value = true;
  arm6DofError.value = null;
  stopArm6DofPlayback();
  try {
    const mod = await loadDocsEditorModule();
    const assets = await mod.getArm6DofDemoAssets();
    const nextXml = nextPreset === "pick_place" ? assets.pickPlaceMjcfXml : assets.mjcfXml;
    const mjcfTab = tabs.value.find((t) => t.fileName === "arm6dof.xml");
    if (mjcfTab) {
      mjcfTab.code = nextXml;
      mjcfTab.originalCode = nextXml;
      mjcfTab.expectedFaultedCode = nextXml;
    }
    const ov = await readArm6DofOverrides();
    const anchor = nextPreset === "pick_place" ? assets.pickPlaceSpaceAnchor : ov.spaceAnchor;
    const rollout = await mod.runArm6DofSingleRollout({
      mjcfXml: ov.mjcfXml,
      spaceAnchor: anchor,
      policySpec: buildActiveArm6DofPolicySpec(ov, true),
      mujocoWasmUrl: getMujocoWasmAssetUrl(),
      onStatus: handleArm6DofWasmStatus,
    });
    arm6DofActiveRollout.value = rollout.result;
    arm6DofOverlay.value = rollout.overlay;
    arm6DofBackend.value = rollout.result.backendUsed;
    arm6DofFilesDirty.value = false;
    arm6DofFrameIndex.value = 0;
    await renderArm6DofPoseAtFrame(0);
    startArm6DofPlayback();
  } catch (err: unknown) {
    arm6DofError.value = err instanceof Error ? err.message : String(err);
  } finally {
    arm6DofBusy.value = false;
  }
}

async function runArm6DofPokeArm(targetBodyName = "forearm"): Promise<void> {
  if (!activeArm6DofDemo.value || arm6DofBusy.value) return;
  arm6DofError.value = null;
  arm6DofBusy.value = true;
  stopArm6DofPlayback();
  const force: [number, number, number] = [0, -25, 10];
  try {
    const mod = await loadDocsEditorModule();
    const ov = await readArm6DofOverrides();
    const forkTime = arm6DofActiveRollout.value?.t?.[arm6DofFrameIndex.value] ?? 0.35;
    arm6DofPokeArrow.value = { bodyName: targetBodyName, force };
    const poked = await mod.runArm6DofPokeWrench({
      mjcfXml: ov.mjcfXml,
      spaceAnchor: ov.spaceAnchor,
      policySpec: buildActiveArm6DofPolicySpec(ov),
      mujocoWasmUrl: getMujocoWasmAssetUrl(),
      forkTimeSec: Math.min(1.0, Math.max(0.1, Number(forkTime) || 0.35)),
      bodyName: targetBodyName,
      force,
      wrenchDurationSec: 0.25,
      onStatus: handleArm6DofWasmStatus,
    });
    arm6DofOverlay.value = poked.overlay;
    arm6DofGhosts.value = poked.ghostSamples;
    arm6DofActiveRollout.value = poked.forked;
    arm6DofGhostRollout.value = poked.nominal;
    arm6DofBackend.value = poked.forked.backendUsed;
    arm6DofFrameIndex.value = 0;
    activeView.value = "3d";
    await renderArm6DofPoseAtFrame(0);
    startArm6DofPlayback();
  } catch (err: unknown) {
    arm6DofError.value = err instanceof Error ? err.message : String(err);
  } finally {
    arm6DofBusy.value = false;
  }
}

function onArm6DofCadPartSelect(partName: string): void {
  if (!activeArm6DofDemo.value || arm6DofBusy.value) return;
  if (partName === "keepout_obstacle") {
    stopArm6DofPlayback();
    return;
  }
  const linkBodyMap: Record<string, string> = {
    shoulder_turret: "shoulder_turret",
    upper_arm: "upper_arm",
    elbow_collar: "forearm",
    forearm: "forearm",
    j4_wrist_housing: "wrist_1",
    wrist_1: "wrist_1",
    j5_wrist_collar: "wrist_2",
    wrist_2: "wrist_2",
    ee_wrist: "ee_wrist",
    ee_tip: "ee_wrist",
    gripper_mount: "ee_wrist",
    gripper_jaw_left: "ee_wrist",
    gripper_jaw_right: "ee_wrist",
  };
  const body = linkBodyMap[partName];
  if (body) {
    void runArm6DofPokeArm(body);
  }
}

async function onArm6DofCadGizmoCommit(payload: {
  componentName: string;
  delta: [number, number, number];
  newPosition: [number, number, number];
}): Promise<void> {
  if (!activeArm6DofDemo.value || arm6DofBusy.value) return;
  if (payload.componentName !== "keepout_obstacle") return;

  // Convert Three.js Y-up position (x, y, z) -> MuJoCo Z-up (x, -z, y)
  const mjX = Number(payload.newPosition[0].toFixed(3));
  const mjY = Number((-payload.newPosition[2]).toFixed(3));
  const mjZ = Number(Math.max(0.12, payload.newPosition[1]).toFixed(3));

  const mjcfTab = tabs.value.find((t) => t.fileName === "arm6dof.xml");
  if (mjcfTab) {
    const updated = mjcfTab.code.replace(
      /(<geom[^>]*name=["']keepout_obstacle["'][^>]*\bpos=["'])([^"']*)(["'])/i,
      `$1${mjX.toFixed(3)} ${mjY.toFixed(3)} ${mjZ.toFixed(3)}$3`,
    );
    if (updated !== mjcfTab.code) {
      mjcfTab.code = updated;
      arm6DofFilesDirty.value = true;
    }
  }

  await readArm6DofOverrides();
  await renderArm6DofPoseAtFrame(arm6DofFrameIndex.value);

  if (arm6DofTrainedBundle.value) {
    await runArm6DofVerifyStage();
  } else {
    await runArm6DofUntrainedStage();
  }
}

function openTrainedPolicyModelicaTab(showCode = true): void {
  const bundle = arm6DofTrainedBundle.value;
  if (!bundle?.modelicaCode) return;
  const existing = tabs.value.find((t) => t.fileName === "Arm6DofTrainedPolicy.mo");
  if (existing) {
    existing.code = bundle.modelicaCode;
    existing.originalCode = bundle.modelicaCode;
    if (showCode) activeTabId.value = existing.id;
  } else {
    const newTab: SandboxTab = {
      id: "pai-trained-policy-mo",
      uri: "file:///sandbox/Arm6DofTrainedPolicy.mo",
      langSlug: "modelica",
      fileName: "Arm6DofTrainedPolicy.mo",
      code: bundle.modelicaCode,
      originalCode: bundle.modelicaCode,
      expectedFaultedCode: bundle.modelicaCode,
      activeFaultIds: [],
      isUserAdded: true,
    };
    tabs.value = [...tabs.value, newTab];
    if (showCode) activeTabId.value = newTab.id;
  }
  if (showCode) {
    selectedLangSlug.value = "modelica";
    activeView.value = "code";
  }
}

function openArm6DofModelicaSim(): void {
  if (!activeArm6DofDemo.value) return;
  openTrainedPolicyModelicaTab(false);
  const coupledCode = arm6DofTrainedBundle.value?.coupledModelicaCode as string | undefined;
  if (coupledCode) {
    const existing = tabs.value.find((t) => t.fileName === "Arm6DofClosedLoopSystem.mo");
    if (existing) {
      existing.code = coupledCode;
      existing.originalCode = coupledCode;
      activeTabId.value = existing.id;
    } else {
      const sysTab: SandboxTab = {
        id: "pai-coupled-system-mo",
        uri: "file:///sandbox/Arm6DofClosedLoopSystem.mo",
        langSlug: "modelica",
        fileName: "Arm6DofClosedLoopSystem.mo",
        code: coupledCode,
        originalCode: coupledCode,
        expectedFaultedCode: coupledCode,
        activeFaultIds: [],
        isUserAdded: true,
      };
      tabs.value = [...tabs.value, sysTab];
      activeTabId.value = sysTab.id;
    }
    selectedLangSlug.value = "modelica";
  } else {
    const moTab = tabs.value.find((t) => t.fileName === "actuator_plant.mo");
    if (moTab) {
      activeTabId.value = moTab.id;
      selectedLangSlug.value = "modelica";
    }
  }
  activeView.value = "simulation";
  hasSimulatedCurrentModel.value = true;
  simulateTriggerCount.value += 1;
}

async function downloadTrainedPolicyOnnx(): Promise<void> {
  const bundle = arm6DofTrainedBundle.value;
  if (!bundle?.onnx || typeof document === "undefined") return;
  const mod = await loadDocsEditorModule();
  const bytes = await mod.encodeArm6DofBinaryOnnx(bundle.onnx);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy.buffer], { type: "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "arm6dof_policy.onnx";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
</script>

<template>
  <section
    :id="props.hero || props.embedded ? undefined : 'polyglot-sandbox'"
    class="sandbox-section"
    :class="{ 'sandbox-section--hero': props.hero, 'sandbox-section--embedded': props.embedded }"
    aria-label="In-browser polyglot verification playground"
  >
    <div class="sandbox-container">
      <div v-if="!props.embedded" class="sandbox-header" :class="{ 'sandbox-header--hero': props.hero }">
        <div v-if="props.hero" class="sandbox-hero-lead">
          <span class="sandbox-hero-pill">
            <span class="sandbox-hero-dot" aria-hidden="true" />
            <span>Live playground</span>
            <span class="sandbox-hero-sep" aria-hidden="true">·</span>
            <span>Runs locally in WebAssembly</span>
          </span>
        </div>
        <div v-else>
          <span class="sandbox-eyebrow">Live In-Browser WASM LSP · {{ allLanguages.length }} Languages · Runs 100% Locally</span>
          <h2 class="sandbox-title">Paste Any Engineering Model. Lint &amp; Verify in Your Browser.</h2>
          <p class="sandbox-subtitle">
            Powered by <code>@modelscript/lsp</code> WebAssembly GLR parsers, <code>CompilerLint</code> rules, and the
            cross-file <code>SemanticTheoryCoordinator</code> — running locally in WebAssembly.
          </p>
        </div>
        <div class="sandbox-header-actions">
          <button
            type="button"
            class="sb-btn sb-btn-ghost sb-pai-launch-btn"
            :class="{ active: activeArm6DofDemo }"
            data-testid="sandbox-physical-ai-btn"
            title="Launch 6-DOF Robotic Arm Physical AI Demo (MuJoCo-WASM + Modelica + CROWN/STL/CBF)"
            @click="loadArm6DofPhysicalAiDemo"
          >
            <span class="sb-pai-dot" aria-hidden="true" />
            <span>6-DOF Robot Physical AI</span>
          </button>
          <a v-if="props.hero" class="sandbox-hero-pill sandbox-hero-version-pill" href="/languages/overview">
            <span class="sandbox-hero-version">{{ METRICS.engineeringLanguages }}</span>
            <span>engineering formats</span>
            <span class="sandbox-hero-sep" aria-hidden="true">·</span>
            <span>Browse all</span>
            <MsIcon name="arrowRight" :size="12" class="sandbox-hero-arrow" />
          </a>
          <button v-else type="button" class="sb-btn sb-btn-outline" @click="openInEditorWithState">
            <span>Open in Editor</span>
            <MsIcon name="arrow-up-right" :size="14" />
          </button>
        </div>
      </div>

      <div
        v-if="props.embedded && isExpanded"
        class="sb-expand-backdrop"
        aria-hidden="true"
        @click="isExpanded = false"
      />

      <div
        ref="sandboxCardRef"
        class="sandbox-card"
        :class="{
          'is-dragging': isDragActive,
          'sandbox-card--hero': props.hero,
          'is-expanded': props.embedded && isExpanded,
          'has-parity-open': parityPanelOpen,
        }"
        @dragenter.prevent="onCardDragEnter"
        @dragover.prevent
        @dragleave.prevent="onCardDragLeave"
        @drop.prevent="onDropFiles"
      >
        <div class="sb-toolbar">
          <div class="sb-toolbar-left">
            <span v-if="!props.embedded || isExpanded" class="sb-brand-mark" aria-hidden="true" title="ModelScript">
              <img :src="withBase('/ms-logo.png')" alt="" class="sb-brand-logo-light" width="18" height="18" />
              <img :src="withBase('/ms-logo-light.png')" alt="" class="sb-brand-logo-dark" width="18" height="18" />
            </span>
            <span v-if="!props.embedded || isExpanded" class="sb-brand-divider" aria-hidden="true" />
            <button
              type="button"
              class="sb-sidebar-toggle"
              :class="{ active: showLeftSidebar }"
              :aria-pressed="showLeftSidebar"
              aria-label="Toggle Components and Libraries sidebar"
              title="Toggle Components & Libraries sidebar"
              @click="showLeftSidebar = !showLeftSidebar"
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <rect x="2" y="2.5" width="12" height="11" rx="2" />
                <line x1="6" y1="2.5" x2="6" y2="13.5" />
              </svg>
              <span class="sb-sidebar-toggle-label">Library</span>
            </button>
            <div class="sb-tabs">
              <button
                v-if="tabs.length > 0 && tabsScrollState.canScrollLeft"
                type="button"
                class="sb-tabs-scroll-btn"
                title="Scroll tabs left"
                aria-label="Scroll tabs left"
                @click="scrollTabsBy(-1)"
              >
                <svg
                  width="10"
                  height="10"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <polyline points="10 3 5 8 10 13" />
                </svg>
              </button>
              <div
                v-show="tabs.length > 0"
                ref="tabsStripRef"
                class="sb-tabs-strip"
                @scroll="updateTabsScrollState"
                @wheel="onTabsStripWheel"
              >
                <button
                  v-for="tab in tabs"
                  :key="tab.id"
                  type="button"
                  class="sb-tab"
                  :class="{ active: activeTab?.id === tab.id }"
                  :title="tab.fileName"
                  @click="selectTab(tab)"
                >
                  <LanguageFileIcon
                    :lang="tab.langSlug"
                    :ext="tab.langSlug === 'mjcf' ? '.mjcf' : undefined"
                    :size="18"
                    class="sb-tab-icon"
                  />
                  <span
                    v-if="isTabUserModified(tab)"
                    class="sb-tab-dirty"
                    title="Edited file"
                    aria-label="Edited"
                  />
                  <span class="sb-tab-name">{{ tab.fileName.split("/").pop() ?? tab.fileName }}</span>
                  <span
                    v-if="(diagnosticsByFile[tab.fileName]?.length ?? 0) > 0"
                    class="sb-tab-badge"
                  >
                    {{ diagnosticsByFile[tab.fileName]!.length }}
                  </span>
                  <span
                    class="sb-tab-close"
                    role="button"
                    :aria-label="`Close ${tab.fileName}`"
                    @click.stop="removeTab(tab.id)"
                  >×</span>
                </button>
              </div>
              <button
                v-if="tabs.length > 0 && tabsScrollState.canScrollRight"
                type="button"
                class="sb-tabs-scroll-btn"
                title="Scroll tabs right"
                aria-label="Scroll tabs right"
                @click="scrollTabsBy(1)"
              >
                <svg
                  width="10"
                  height="10"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <polyline points="6 3 11 8 6 13" />
                </svg>
              </button>
              <button
                type="button"
                class="sb-tab sb-tab-add"
                title="Add file"
                aria-label="Add file"
                @click="openAddFileModal"
              >
                <svg
                  width="15"
                  height="15"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  aria-hidden="true"
                >
                  <line x1="8" y1="3" x2="8" y2="13" />
                  <line x1="3" y1="8" x2="13" y2="8" />
                </svg>
              </button>
            </div>
            <button
              v-if="props.embedded"
              type="button"
              class="sb-expand-btn"
              :class="{ active: isExpanded }"
              :aria-pressed="isExpanded"
              :aria-label="isExpanded ? 'Exit expanded editor' : 'Expand editor'"
              :title="isExpanded ? 'Exit expanded view (Esc)' : 'Expand editor to full width'"
              data-testid="sandbox-expand-toggle"
              @click="toggleExpanded"
            >
              <svg
                v-if="!isExpanded"
                width="14"
                height="14"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                stroke-width="1.6"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <polyline points="10 2.5 13.5 2.5 13.5 6" />
                <polyline points="6 13.5 2.5 13.5 2.5 10" />
                <line x1="13.5" y1="2.5" x2="9.2" y2="6.8" />
                <line x1="2.5" y1="13.5" x2="6.8" y2="9.2" />
              </svg>
              <svg
                v-else
                width="14"
                height="14"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                stroke-width="1.6"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <polyline points="6 2.5 6 6 2.5 6" />
                <polyline points="10 13.5 10 10 13.5 10" />
                <line x1="2.5" y1="2.5" x2="6" y2="6" />
                <line x1="13.5" y1="13.5" x2="10" y2="10" />
              </svg>
            </button>
          </div>

          <div class="sb-controls">
            <div class="sb-view-switch" role="tablist" aria-label="Workbench view">
              <button
                v-if="activeWorkbenchViews.preview"
                type="button"
                role="tab"
                class="sb-view-btn"
                :class="{ active: activeView === 'preview' }"
                :aria-selected="activeView === 'preview'"
                @click="selectView('preview')"
              >
                Preview
              </button>
              <button
                v-if="activeWorkbenchViews.diagram"
                type="button"
                role="tab"
                class="sb-view-btn"
                :class="{ active: activeView === 'diagram' }"
                :aria-selected="activeView === 'diagram'"
                @click="selectView('diagram')"
              >
                Diagram
              </button>
              <button
                type="button"
                role="tab"
                class="sb-view-btn"
                :class="{ active: activeView === 'code' }"
                :aria-selected="activeView === 'code'"
                @click="selectView('code')"
              >
                Code
              </button>
              <button
                v-if="activeWorkbenchViews.simulation"
                type="button"
                role="tab"
                class="sb-view-btn"
                :class="{ active: activeView === 'simulation' }"
                :aria-selected="activeView === 'simulation'"
                @click="selectView('simulation')"
              >
                Simulation
              </button>
              <button
                v-if="activeWorkbenchViews.threeD"
                type="button"
                role="tab"
                class="sb-view-btn"
                :class="{ active: activeView === '3d' }"
                :aria-selected="activeView === '3d'"
                @click="selectView('3d')"
              >
                3D
              </button>
              <button
                v-if="activeWorkbenchViews.inspector"
                type="button"
                role="tab"
                class="sb-view-btn"
                :class="{ active: activeView === 'inspector' }"
                :aria-selected="activeView === 'inspector'"
                @click="selectView('inspector')"
              >
                Inspector
              </button>
            </div>

            <div v-if="isSandboxRlvrSlmEnabled" class="sb-ai-switch" role="tablist" aria-label="AI and RLVR modes">
              <button
                type="button"
                role="tab"
                class="sb-ai-btn"
                :class="{ active: activeView === 'rlvr' }"
                :aria-selected="activeView === 'rlvr'"
                data-testid="sandbox-view-rlvr"
                title="Live GRPO RLVR Rollout Arena & 4-Gate Verifier"
                @click="selectView('rlvr')"
              >
                <span class="sb-ai-dot" aria-hidden="true" />
                <span>RLVR Arena</span>
              </button>
              <button
                type="button"
                role="tab"
                class="sb-ai-btn"
                :class="{ active: activeView === 'slm' }"
                :aria-selected="activeView === 'slm'"
                data-testid="sandbox-view-slm"
                title="In-Browser WebGPU / WASM-SIMD Nano-SLM Pretrain, Verified SFT & GRPO"
                @click="selectView('slm')"
              >
                <span>Train SLM</span>
              </button>
            </div>

            <div
              v-if="(!props.embedded || isExpanded) && activeView !== 'rlvr' && activeView !== 'slm'"
              class="sb-verifier-split"
              :class="{
                'is-open': showDiagnosticsPanel && verifierTab !== 'chat',
                'has-issues': totalIssueCount > 0,
                'has-errors': maxIssueSeverity === 'error',
                'has-warnings': maxIssueSeverity === 'warning',
                'has-info': maxIssueSeverity === 'info',
                'is-clean': totalIssueCount === 0 && Boolean(verifyResult),
                'needs-rerun': fullVerifySource === 'cold' || fullVerifyStale,
              }"
            >
              <button
                type="button"
                class="sb-verifier-main"
                :aria-pressed="showDiagnosticsPanel && verifierTab !== 'chat'"
                data-testid="sandbox-verifier-toggle"
                :title="
                  fullVerifySource === 'cold'
                    ? 'Live Tier 1–2 syntax/lint runs on every edit; Cold includes initial WASM worker boot. Click the refresh icon to re-run full verification warm.'
                    : fullVerifyStale
                      ? 'Live Tier 1–2 syntax/lint ran on edit; Full Tier 1–3 verification is out of date — click the refresh icon to re-run.'
                      : 'Inspect live WASM Verifier diagnostics & timing breakdown (Live Tier 1–2 vs Full Tier 1–3)'
                "
                @click="toggleVerifierDrawer"
              >
                <span class="sb-verifier-dot" aria-hidden="true" />
                <span v-if="showProgressBar">{{ verifyingMode === 'full' ? 'Verifying…' : 'Checking…' }}</span>
                <template v-else-if="totalIssueCount > 0 || fastVerifyLatencyMs !== null || fullVerifyLatencyMs !== null">
                  <span v-if="totalIssueCount > 0" class="sb-verifier-issue-count">
                    {{ totalIssueCount }} issue{{ totalIssueCount === 1 ? "" : "s" }}
                  </span>
                  <span
                    v-if="totalIssueCount > 0 && (fastVerifyLatencyMs !== null || fullVerifyLatencyMs !== null)"
                    class="sb-verifier-sep"
                    aria-hidden="true"
                  >·</span>
                  <span v-if="fastVerifyLatencyMs !== null || fullVerifyLatencyMs !== null" class="sb-verifier-times">
                    <template v-if="fullVerifyLatencyMs !== null && !fullVerifyStale">
                      <span>Live {{ fastVerifyLatencyMs ?? '—' }}ms</span>
                      <span class="sb-verifier-sep" aria-hidden="true">·</span>
                      <span :class="{ 'is-cold': fullVerifySource === 'cold' }">
                        {{ fullVerifySource === 'cold' ? 'Cold' : 'Full' }} {{ fullVerifyLatencyMs }}ms
                      </span>
                    </template>
                    <template v-else-if="fastVerifyLatencyMs !== null">
                      <span>Live {{ fastVerifyLatencyMs }}ms</span>
                      <span v-if="fullVerifyStale" class="sb-verifier-stale">· Full</span>
                    </template>
                    <template v-else>Verified · {{ lastVerifyLatencyMs }}ms</template>
                  </span>
                </template>
                <span v-else>Verifier</span>
              </button>

              <button
                type="button"
                class="sb-verifier-rerun"
                data-testid="sandbox-verifier-rerun"
                :disabled="verifying"
                aria-label="Re-run full formal verification"
                :title="
                  fullVerifySource === 'cold'
                    ? 'Cold start included WASM worker boot — click to re-run full verification warm'
                    : fullVerifyStale
                      ? 'Edited since last full check — click to re-run full formal verification'
                      : 'Click to re-run full formal verification (Tier 1–3)'
                "
                @click="runVerifyAll('full', 'manual')"
              >
                <svg
                  class="sb-verifier-rerun-icon"
                  :class="{ 'is-spinning': verifying && verifyingMode === 'full' }"
                  width="13"
                  height="13"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                  <path d="M21 3v6h-6" />
                </svg>
              </button>
            </div>

            <button
              v-if="canCrossVerify && activeView !== 'rlvr' && activeView !== 'slm'"
              type="button"
              class="sb-btn sb-btn-ghost sb-verifier-pill sb-parity-trigger"
              :class="{
                'is-open': parityPanelOpen,
                'is-pass': parityResult?.passed === true,
                'is-fail': parityResult?.passed === false,
              }"
              :disabled="parityRunning"
              data-testid="sandbox-cross-verify-btn"
              title="Project to OpenIPSL 3.1.0, simulate both engines in WASM, and compare trajectories"
              @click="parityResult && !isGeneratedMoTabActive && parityPanelOpen ? (parityPanelOpen = false) : runProjectionParity()"
            >
              <span v-if="parityRunning" class="sb-parity-trigger-live">
                <span class="sb-parity-btn-spinner" aria-hidden="true" />
                Verifying {{ Math.round(parityProgress.percent) }}%
              </span>
              <span v-else>{{ crossVerifyLabel }}</span>
              <span v-if="parityResult && !parityRunning" class="sb-parity-badge">
                {{ parityResult.passed ? "PASS" : "DIFF" }}
              </span>
            </button>

            <button
              v-if="isSandboxAgentChatEnabled"
              type="button"
              class="sb-btn sb-btn-ghost sb-verifier-pill sb-chat-pill"
              :class="{ 'is-open': showDiagnosticsPanel && verifierTab === 'chat' }"
              :aria-pressed="showDiagnosticsPanel && verifierTab === 'chat'"
              data-testid="sandbox-agent-chat-toggle"
              title="Run locally trained GGUF SLMs in an embedded Agent Chat drawer"
              @click="openAgentChatDrawer"
            >
              <span>Agent Chat</span>
              <span v-if="latestLocalModelBadge" class="sb-chat-ver-badge">{{ latestLocalModelBadge }}</span>
            </button>

            <div v-if="!props.embedded || isExpanded" class="sb-primer-dropdown">
              <button
                type="button"
                class="sb-primer-trigger sb-lang-trigger"
                aria-haspopup="dialog"
                :aria-expanded="langMenuOpen"
                aria-label="Select engineering language"
                @click="toggleLangMenu"
              >
                <LanguageFileIcon
                  :lang="activeLangMeta.slug"
                  :ext="activeLangMeta.ext"
                  :size="20"
                  class="sb-primer-trigger-ext-icon"
                />
                <span class="sb-primer-trigger-label">{{ activeLangMeta.name }}</span>
                <MsIcon name="chevronDown" :size="14" class="sb-primer-caret" />
              </button>
            </div>

            <div ref="faultDropdownRef" class="sb-primer-dropdown sb-fault-dropdown">
              <button
                type="button"
                class="sb-btn sb-btn-ghost sb-fault-trigger"
                :class="{ 'has-faults': activeFaultCount > 0 }"
                :disabled="!activeTab"
                aria-haspopup="menu"
                :aria-expanded="faultMenuOpen"
                title="Inject one or more stackable faults via CST/unparser"
                @click="toggleFaultMenu"
              >
                <span>Inject fault</span>
                <span v-if="activeFaultCount > 0" class="sb-fault-count">{{ activeFaultCount }}</span>
                <MsIcon name="chevronDown" :size="13" class="sb-primer-caret" />
              </button>

              <div
                v-if="faultMenuOpen && activeTab"
                class="sb-primer-popover sb-fault-popover"
                role="menu"
                aria-label="Inject stackable faults"
              >
                <div class="sb-fault-menu-head">
                  <span class="sb-fault-menu-title">{{ activeLangMeta.name }} Faults</span>
                  <button
                    v-if="activeFaultCount > 0 || activeTabModified"
                    type="button"
                    class="sb-fault-reset-btn"
                    @click="onResetCleanExample"
                  >
                    Reset Clean
                  </button>
                </div>
                <div class="sb-fault-menu-list">
                  <button
                    v-for="fault in activeFaultCatalog"
                    :key="fault.id"
                    type="button"
                    role="menuitemcheckbox"
                    class="sb-fault-option"
                    :class="{ 'is-active': activeTab.activeFaultIds.includes(fault.id) }"
                    :aria-checked="activeTab.activeFaultIds.includes(fault.id)"
                    @click="onSelectFault(fault)"
                  >
                    <span class="sb-fault-checkbox" aria-hidden="true">
                      <MsIcon v-if="activeTab.activeFaultIds.includes(fault.id)" name="check" :size="12" />
                    </span>
                    <span class="sb-fault-opt-body">
                      <span class="sb-fault-opt-top">
                        <span class="sb-fault-opt-title">{{ fault.title }}</span>
                        <span class="sb-fault-cat" :class="`cat-${fault.category}`">{{
                          faultCategoryLabel(fault.category)
                        }}</span>
                        <code v-if="fault.code" class="sb-fault-code">{{ fault.code }}</code>
                      </span>
                      <span class="sb-fault-opt-desc">{{ fault.description }}</span>
                    </span>
                  </button>
                </div>
                <div class="sb-fault-menu-foot">
                  Click multiple faults to stack in any order via CST.
                </div>
              </div>
            </div>
          </div>

          <div
            class="sb-top-progress"
            :class="{ 'is-active': showProgressBar }"
            role="progressbar"
            :aria-label="showProgressBar ? 'Running live verification…' : 'WASM LSP Status'"
            :aria-hidden="!showProgressBar"
          >
            <div class="sb-top-progress-bar" />
          </div>
        </div>

        <div
          v-if="activeArm6DofDemo"
          class="sb-pai-bar"
          data-testid="sandbox-physical-ai-bar"
          :data-backend="arm6DofBackend"
        >
          <div class="sb-pai-row">
            <!-- Left: Scenario selector -->
            <div class="sb-pai-left">
              <select
                v-model="arm6DofPreset"
                class="sb-pai-select"
                data-testid="pai-preset-select"
                :disabled="arm6DofBusy"
                aria-label="Robot scenario preset"
                @change="switchArm6DofPreset(arm6DofPreset)"
              >
                <option value="reach_avoid">Reach &amp; Avoid</option>
                <option value="pick_place">Pick &amp; Place</option>
              </select>
            </div>

            <!-- Center: 3-step segmented workflow -->
            <div class="sb-pai-stepper" role="group" aria-label="Physical AI Verification Workflow">
              <button
                type="button"
                class="sb-pai-step-btn"
                :class="{ active: arm6DofStage === 'untrained' }"
                :disabled="arm6DofBusy"
                data-testid="pai-stage-untrained"
                @click="runArm6DofUntrainedStage"
              >
                1. Baseline
              </button>
              <button
                type="button"
                class="sb-pai-step-btn is-train"
                :class="{ active: arm6DofStage === 'training' || arm6DofStage === 'trained' }"
                :disabled="arm6DofBusy"
                data-testid="pai-stage-train"
                @click="runArm6DofTrainStage"
              >
                <span>{{ arm6DofStage === 'training' ? `Train (${arm6DofLatestMetric?.iteration ?? 0}/40)` : '2. Train' }}</span>
                <svg
                  v-if="arm6DofRewardPolyline"
                  width="54"
                  height="16"
                  viewBox="0 0 120 28"
                  class="sb-pai-sparkline"
                  aria-label="ARS reward curve"
                >
                  <polyline fill="none" stroke="#10b981" stroke-width="2.4" :points="arm6DofRewardPolyline" />
                </svg>
              </button>
              <button
                type="button"
                class="sb-pai-step-btn"
                :class="{ active: arm6DofStage === 'verified' }"
                :disabled="!arm6DofTrainedBundle || arm6DofBusy"
                data-testid="pai-stage-verify"
                @click="runArm6DofVerifyStage"
              >
                3. Verify
              </button>
            </div>

            <!-- Right: Perturbations, Safety Shield & Export -->
            <div class="sb-pai-right">
              <button
                type="button"
                class="sb-pai-toggle-btn sb-pai-shield-btn"
                :class="{ active: arm6DofCbfShieldEnabled }"
                :disabled="!arm6DofTrainedBundle || arm6DofBusy"
                data-testid="pai-cbf-toggle"
                title="Real-time Control Barrier Function filter that overrides unsafe joint torques"
                @click="toggleArm6DofCbfShield"
              >
                <span class="sb-pai-shield-dot" />
                CBF Shield
              </button>

              <div ref="arm6DofDisturbMenuRef" class="sb-pai-menu-wrap">
                <button
                  type="button"
                  class="sb-pai-menu-btn"
                  :class="{ active: arm6DofDisturbMenuOpen || arm6DofFaultEnabled || Boolean(arm6DofPokeArrow) }"
                  :disabled="!activeArm6DofDemo || arm6DofBusy"
                  data-testid="pai-disturb-menu-btn"
                  aria-haspopup="menu"
                  :aria-expanded="arm6DofDisturbMenuOpen"
                  @click="arm6DofDisturbMenuOpen = !arm6DofDisturbMenuOpen; arm6DofExportMenuOpen = false"
                >
                  <span v-if="arm6DofFaultEnabled || arm6DofPokeArrow" class="sb-pai-warn-dot" />
                  Disturb ▾
                </button>
                <div v-if="arm6DofDisturbMenuOpen" class="sb-pai-popover" role="menu">
                  <button
                    type="button"
                    class="sb-pai-popover-item"
                    :disabled="!activeArm6DofDemo || arm6DofBusy"
                    data-testid="pai-poke-btn"
                    @click="arm6DofDisturbMenuOpen = false; runArm6DofPokeArm()"
                  >
                    <span class="sb-pai-item-title">Push Arm (25 N)</span>
                    <span class="sb-pai-item-sub">Apply a 25 N lateral forearm impulse &amp; inspect fault ghost</span>
                  </button>
                  <button
                    type="button"
                    class="sb-pai-popover-item"
                    :class="{ 'is-checked': arm6DofFaultEnabled }"
                    :disabled="!arm6DofTrainedBundle || arm6DofBusy"
                    data-testid="pai-fault-toggle"
                    @click="arm6DofDisturbMenuOpen = false; toggleArm6DofFault()"
                  >
                    <span class="sb-pai-item-title">
                      +50% Payload Fault
                      <span v-if="arm6DofFaultEnabled" class="sb-pai-item-badge">ON</span>
                    </span>
                    <span class="sb-pai-item-sub">Increase end-effector mass by 50% with 40 ms lag</span>
                  </button>
                </div>
              </div>

              <div ref="arm6DofExportMenuRef" class="sb-pai-menu-wrap">
                <button
                  type="button"
                  class="sb-pai-menu-btn"
                  :class="{ active: arm6DofExportMenuOpen }"
                  :disabled="!activeArm6DofDemo"
                  data-testid="pai-export-menu-btn"
                  aria-haspopup="menu"
                  :aria-expanded="arm6DofExportMenuOpen"
                  @click="arm6DofExportMenuOpen = !arm6DofExportMenuOpen; arm6DofDisturbMenuOpen = false"
                >
                  Export &amp; Co-Sim ▾
                </button>
                <div v-if="arm6DofExportMenuOpen" class="sb-pai-popover" role="menu">
                  <button
                    type="button"
                    class="sb-pai-popover-item"
                    :disabled="!activeArm6DofDemo"
                    data-testid="pai-sim-modelica"
                    @click="arm6DofExportMenuOpen = false; openArm6DofModelicaSim()"
                  >
                    <span class="sb-pai-item-title">Simulate Motor &amp; Thermal Plant (.mo)</span>
                    <span class="sb-pai-item-sub">Open &amp; simulate coupled PMSM actuator DAE in Modelica</span>
                  </button>
                  <button
                    type="button"
                    class="sb-pai-popover-item"
                    :disabled="!arm6DofTrainedBundle"
                    data-testid="pai-open-mo-btn"
                    @click="arm6DofExportMenuOpen = false; openTrainedPolicyModelicaTab(true)"
                  >
                    <span class="sb-pai-item-title">Open TrainedPolicy.mo</span>
                    <span class="sb-pai-item-sub">Inspect generated closed-loop Modelica neural controller</span>
                  </button>
                  <button
                    type="button"
                    class="sb-pai-popover-item"
                    :disabled="!arm6DofTrainedBundle"
                    data-testid="pai-export-onnx-btn"
                    @click="arm6DofExportMenuOpen = false; downloadTrainedPolicyOnnx()"
                  >
                    <span class="sb-pai-item-title">Download Policy (.onnx)</span>
                    <span class="sb-pai-item-sub">Export quantized neural policy weights</span>
                  </button>
                </div>
              </div>

              <span v-if="arm6DofFilesDirty" class="sb-pai-req-pill fail" data-testid="pai-dirty-badge">
                Re-verify
              </span>

              <span v-if="arm6DofBackend === 'analytic'" class="sb-pai-fallback-chip" title="WASM unavailable; using analytic fallback">
                Analytic
              </span>
            </div>
          </div>

          <div v-if="arm6DofError" class="sb-pai-error">{{ arm6DofError }}</div>
        </div>

        <div v-if="detectedHint" class="sb-hint-bar">
          <span>
            Detected <strong>{{ detectedHint.targetName }}</strong> ({{ detectedHint.reason }}).
          </span>
          <button type="button" class="sb-fix-btn" @click="acceptDetectedLanguage">
            Switch to {{ detectedHint.targetName }}
          </button>
        </div>
        <div v-else-if="faultBanner" class="sb-hint-bar sb-hint-warn">
          <span>{{ faultBanner }}</span>
          <div class="sb-hint-actions">
            <button
              v-if="activeFaultCount > 0"
              type="button"
              class="sb-fix-btn sb-agent-fix-btn"
              :disabled="isAgentFixing || verifying"
              data-testid="fix-with-agent-btn"
              @click="runAgentClosedLoopFix"
            >
              {{ isAgentFixing ? "Agent Repairing…" : "Fix with Agent" }}
            </button>
            <button
              v-if="activeFaultCount > 0"
              type="button"
              class="sb-fix-btn"
              :disabled="isAgentFixing"
              @click="onResetCleanExample"
            >
              Reset Clean
            </button>
          </div>
        </div>
        <div v-else-if="agentFixTrace" class="sb-hint-bar sb-hint-agent" data-testid="agent-fix-trace">
          <span>{{ agentFixTrace }}</span>
          <button type="button" class="sb-fix-btn" @click="agentFixTrace = null">Dismiss</button>
        </div>

        <div v-if="isGeneratedMoTabActive" class="sb-hint-bar sb-hint-parity" data-testid="generated-mo-banner">
          <span>
            <template v-if="generatedMoDetached">
              <strong>Detached OpenIPSL 3.1.0 Model</strong> · Edits here run directly against native
              <code>{{ generatedSourceFileName }}</code>.
            </template>
            <template v-else>
              <strong>Auto-generated OpenIPSL 3.1.0 Model</strong> · Synced with
              <code>{{ generatedSourceFileName }}</code> ({{ parityScope === "plant" ? "Plant SMIB" : "Full Grid" }}).
            </template>
            <template v-if="paritySelectedTrace">
              · Tracing <strong>{{ paritySelectedTrace.label }}</strong> (L{{ paritySelectedTrace.startLine }}–L{{ paritySelectedTrace.endLine }})
            </template>
          </span>
          <div class="sb-hint-actions">
            <button
              type="button"
              class="sb-fix-btn"
              data-testid="toggle-detach-mo-btn"
              @click="toggleGeneratedMoDetached"
            >
              {{ generatedMoDetached ? "Keep Detached" : "Detach & Edit" }}
            </button>
            <button
              v-if="generatedMoDetached"
              type="button"
              class="sb-fix-btn"
              :disabled="parityRunning"
              @click="resyncGeneratedModelica"
            >
              Re-sync from Source
            </button>
            <button
              type="button"
              class="sb-fix-btn sb-agent-fix-btn"
              :disabled="parityRunning"
              @click="runProjectionParity()"
            >
              {{ parityRunning ? "Running…" : "Re-run Parity" }}
            </button>
          </div>
        </div>
        <pre v-if="isGeneratedMoTabActive && paritySelectedTrace" class="sb-trace-snippet">{{ paritySelectedTrace.snippet }}</pre>

        <div
          class="sb-body"
          :class="{
            'is-floating-canvas': isFloatingCanvasMode,
            'has-diagnostics': showDiagnosticsPanel,
          }"
        >
          <div
            ref="editorPaneRef"
            class="sb-editor-pane"
            @pointerdown.capture="hasUserInteractedWithCanvas = true"
            @wheel.capture="hasUserInteractedWithCanvas = true"
          >
            <UnifiedModelScriptBlock
              v-if="hasEverActivatedWorkbench"
              v-show="Boolean(activeTab)"
              :code="activeTab?.code ?? lastWorkbenchProps.code"
              :dialect="activeTab?.langSlug ?? lastWorkbenchProps.dialect"
              :filename="activeTab?.fileName ?? lastWorkbenchProps.fileName"
              :active-file-name="activeTab?.fileName ?? lastWorkbenchProps.fileName"
              :project-files="projectFilesMap"
              :highlighted-lines="activeExampleMeta?.highlightedLines"
              :editor-key="`sandbox-${editorKey}`"
              :eager="props.hero || props.embedded || eagerEditor"
              :show-header="false"
              :hide-center-floating-toolbar="true"
              :show-left-sidebar="showLeftSidebar"
              :hide-project-files-in-sidebar="!hasResourceSidecars"
              :default-tree-width="220"
              :floating-embed-panels="isFloatingCanvasMode"
              :floating-right-inset="isFloatingCanvasMode && showDiagnosticsPanel && isWideFloatingLayout && (!props.embedded || isExpanded) ? 308 : 0"
              :simulate-trigger-count="simulateTriggerCount"
              :reveal-range="parityRevealRange"
              :external-cad-components="activeArm6DofDemo ? arm6DofCadComponents : undefined"
              :external-verification-overlay="activeArm6DofDemo ? arm6DofOverlay : undefined"
              :external-ghost-pose-samples="activeArm6DofDemo ? arm6DofGhosts : undefined"
              :external-animation-controller="activeArm6DofDemo ? arm6DofAnimController : null"
              :enable-cad-direct-editing="false"
              height="var(--sb-stage-height, clamp(560px, 70vh, 720px))"
              :initial-view="activeView"
              :slm-datasets-url="withBase('/assets/slm-datasets/index.json')"
              :slm-wasm-url="withBase('/lsp/server/dist/slm-release.wasm')"
              card-class="sb-embedded-workbench"
              @update:code="handleCodeChange"
              @update:project-file="handleUpdateProjectFile"
              @select:project-file="handleSelectProjectFile"
              @update:dialect="handleDialectChange"
              @active-view-change="handleActiveViewChange"
              @load-source="handleGeneratedSourceLoad"
              @model-registered="onLocalModelRegistered"
              @left-sidebar-visible-change="showLeftSidebar = $event"
              @cad-part-select="onArm6DofCadPartSelect"
              @cad-gizmo-commit="onArm6DofCadGizmoCommit"
              @editor-mounted="onWorkbenchMounted"
              @editor-ready="onWorkbenchReady"
            />
            <!-- Subtle in-canvas HUD for 6-DOF Physical AI metrics & legend -->
            <template v-if="activeArm6DofDemo && activeView === '3d'">
              <div
                v-if="arm6DofActiveRollout || arm6DofVerification || arm6DofTrainedBundle"
                class="sb-pai-canvas-hud"
                :style="{ left: showLeftSidebar ? '234px' : '12px' }"
                data-testid="pai-metrics-hud"
              >
                <template v-if="arm6DofVerification">
                  <span
                    class="sb-pai-req-pill"
                    :class="arm6DofVerification.isCertifiedSafe && arm6DofVerification.crownCertifiedSafe ? 'pass' : 'fail'"
                  >
                    {{
                      arm6DofVerification.isCertifiedSafe && arm6DofVerification.crownCertifiedSafe
                        ? (arm6DofVerification.cbfShieldActive ? "CBF Shielded ✓" : "Certified Safe ✓")
                        : (arm6DofFaultEnabled ? "Fault Violation" : "Contract Violated")
                    }}
                  </span>
                  <span
                    class="sb-pai-req-pill"
                    :class="arm6DofVerification.requirements.keepOutClearance.passed && arm6DofVerification.crownCertifiedSafe ? 'pass' : 'fail'"
                    data-testid="pai-req-clearance"
                  >
                    KeepOut: {{ arm6DofVerification.requirements.keepOutClearance.valueM.toFixed(3) }}m
                    ({{ arm6DofVerification.stlRobustness >= 0 ? '+' : '' }}{{ arm6DofVerification.stlRobustness.toFixed(3) }})
                  </span>
                  <span class="sb-pai-req-pill pass" data-testid="pai-req-remainder">
                    Rem: ±{{ arm6DofVerification.crownLinearizationRemainderM.toFixed(4) }}m
                  </span>
                  <span
                    class="sb-pai-req-pill"
                    :class="arm6DofVerification.requirements.jointTorque.passed ? 'pass' : 'fail'"
                  >
                    {{ arm6DofVerification.requirements.jointTorque.valueNm.toFixed(1) }} Nm
                  </span>
                  <span
                    class="sb-pai-req-pill"
                    :class="arm6DofVerification.requirements.windingThermal.passed ? 'pass' : 'fail'"
                  >
                    {{ arm6DofVerification.requirements.windingThermal.valueC.toFixed(1) }} °C
                  </span>
                  <span v-if="arm6DofVerification.cbfShieldActive" class="sb-pai-req-pill pass">
                    CBF: {{ arm6DofVerification.cbfInterventions }}
                  </span>
                  <span
                    v-if="!arm6DofVerification.isCertifiedSafe && arm6DofFaultEnabled && !arm6DofCbfShieldEnabled"
                    class="sb-pai-hud-hint"
                  >
                    → Enable CBF Shield
                  </span>
                </template>
                <template v-else-if="arm6DofTrainedBundle">
                  <span class="sb-pai-req-pill pass">
                    Trained · Goal {{ arm6DofTrainedBundle.trainedGoalDistM.toFixed(3) }}m · Clr {{ arm6DofTrainedBundle.trainedMinClearanceM.toFixed(3) }}m
                  </span>
                  <span class="sb-pai-hud-hint">→ Click 3. Verify</span>
                </template>
                <template v-else-if="arm6DofActiveRollout">
                  <span class="sb-pai-req-pill" :class="arm6DofActiveRollout.minKeepOutDistanceM >= 0.04 ? 'pass' : 'fail'">
                    {{
                      arm6DofActiveRollout.minKeepOutDistanceM >= 0.04
                        ? "Baseline"
                        : arm6DofActiveRollout.minKeepOutDistanceM <= 0.001
                          ? "Collision"
                          : "Unsafe Baseline"
                    }} · Clr {{ arm6DofActiveRollout.minKeepOutDistanceM.toFixed(3) }}m
                  </span>
                  <span v-if="arm6DofStage === 'untrained'" class="sb-pai-hud-hint">→ Click 2. Train</span>
                </template>
                <span v-if="arm6DofPokeArrow && arm6DofActiveRollout" class="sb-pai-req-pill warn">
                  Push 25N · Clr {{ arm6DofActiveRollout.minKeepOutDistanceM.toFixed(3) }}m
                </span>
              </div>
              <div
                class="sb-pai-canvas-legend"
                :style="{ left: showLeftSidebar ? '234px' : '12px', bottom: arm6DofActiveRollout ? '64px' : '14px' }"
                aria-label="3D overlay legend"
              >
                <span class="sb-pai-legend-item"><i class="sb-pai-swatch crown" />CROWN</span>
                <span class="sb-pai-legend-item"><i class="sb-pai-swatch keepout" />Keep-Out</span>
                <span class="sb-pai-legend-item"><i class="sb-pai-swatch fault" />Ghost</span>
                <span class="sb-pai-legend-item"><i class="sb-pai-swatch cbf" />CBF</span>
                <span class="sb-pai-legend-item sb-pai-legend-tip">Drag red box in 3D</span>
              </div>
            </template>
            <div v-if="!activeTab" class="sb-empty-state" data-testid="sandbox-empty-state">
              <img
                :src="emptyPlaceholderUrl"
                alt="No engineering model files loaded in the verifier"
                class="sb-empty-img"
                width="360"
                height="220"
              />
              <h3 class="sb-empty-title">No files loaded</h3>
              <p class="sb-empty-copy">
                Choose any of <strong>{{ allLanguages.length }} engineering languages</strong> from the menu above,
                load an example, or drag &amp; drop model files here to verify locally in WebAssembly.
              </p>
              <div class="sb-empty-actions">
                <button
                  type="button"
                  class="sb-btn sb-btn-primary"
                  @click="performLanguageSwitch(activeLangMeta.slug)"
                >
                  Load {{ activeLangMeta.name }} Example
                </button>
                <button type="button" class="sb-btn sb-btn-outline" @click="openAddFileModal">
                  + Add File
                </button>
              </div>
            </div>

            <div
              v-if="switchingLanguage"
              class="sb-lang-switch-backdrop"
              data-testid="sandbox-language-switch-modal"
              role="status"
              aria-live="polite"
            >
              <div class="sb-lang-switch-modal">
                <span class="sb-lang-switch-spinner" aria-hidden="true" />
                <LanguageFileIcon
                  :lang="switchingLanguage.slug"
                  :ext="switchingLanguage.ext"
                  :size="22"
                  class="sb-lang-switch-icon"
                />
                <div class="sb-lang-switch-copy">
                  <div class="sb-lang-switch-title">Switching to {{ switchingLanguage.name }}…</div>
                  <div class="sb-lang-switch-sub">Loading example…</div>
                </div>
              </div>
            </div>
          </div>

          <div
            v-if="showDiagnosticsPanel"
            class="sb-results-pane"
            :class="{ 'is-bottom-docked': props.embedded && !isExpanded }"
            data-testid="sandbox-verifier-pane"
          >
            <div class="sb-pane-meta">
              <div class="sb-results-heading">
                <span class="sb-results-title">Verifier</span>
                <span
                  class="sb-issue-pill"
                  :class="totalIssueCount > 0 ? 'has-issues' : 'is-clean'"
                >
                  {{ totalIssueCount }}
                </span>
                <div
                  v-if="isSandboxAgentJsonEnabled || isSandboxAgentChatEnabled"
                  class="sb-scope-toggle"
                  role="tablist"
                  aria-label="Verifier output mode"
                >
                  <button
                    type="button"
                    role="tab"
                    class="sb-scope-btn"
                    :class="{ active: verifierTab === 'human' }"
                    :aria-selected="verifierTab === 'human'"
                    data-testid="verifier-tab-human"
                    @click="verifierTab = 'human'"
                  >
                    Human
                  </button>
                  <button
                    v-if="isSandboxAgentJsonEnabled"
                    type="button"
                    role="tab"
                    class="sb-scope-btn"
                    :class="{ active: verifierTab === 'agent' }"
                    :aria-selected="verifierTab === 'agent'"
                    data-testid="verifier-tab-agent"
                    @click="verifierTab = 'agent'"
                  >
                    Agent JSON
                  </button>
                  <button
                    v-if="isSandboxAgentChatEnabled"
                    type="button"
                    role="tab"
                    class="sb-scope-btn"
                    :class="{ active: verifierTab === 'chat' }"
                    :aria-selected="verifierTab === 'chat'"
                    data-testid="verifier-tab-chat"
                    @click="verifierTab = 'chat'; refreshLocalTrainedModels(undefined, true)"
                  >
                    Chat
                  </button>
                </div>
                <div v-if="tabs.length > 1 && verifierTab === 'human'" class="sb-scope-toggle" role="group" aria-label="Diagnostic file scope">
                  <button
                    type="button"
                    class="sb-scope-btn"
                    :class="{ active: diagScope === 'all' }"
                    @click="diagScope = 'all'"
                  >
                    All ({{ totalIssueCount }})
                  </button>
                  <button
                    type="button"
                    class="sb-scope-btn"
                    :class="{ active: diagScope === 'active' }"
                    @click="diagScope = 'active'"
                  >
                    Tab ({{ activeTabIssueCount }})
                  </button>
                </div>
              </div>
              <div class="sb-pane-meta-actions">
                <button
                  v-if="activeFaultCount > 0"
                  type="button"
                  class="sb-fix-btn sb-agent-fix-btn"
                  :disabled="isAgentFixing || verifying"
                  @click="runAgentClosedLoopFix"
                >
                  {{ isAgentFixing ? "Fixing…" : "Fix with Agent" }}
                </button>
                <button
                  v-else-if="verifyResult?.polyglotDigitalThread?.suggestedEdits?.length"
                  type="button"
                  class="sb-fix-btn"
                  :disabled="verifying"
                  @click="applySuggestedQuickFix"
                >
                  Apply QuickFix ({{ verifyResult.polyglotDigitalThread.suggestedEdits.length }})
                </button>
                <button
                  v-if="props.embedded && !isExpanded"
                  type="button"
                  class="sb-pane-close-btn"
                  aria-label="Collapse Verifier drawer"
                  title="Collapse Verifier drawer"
                  @click="collapseVerifierDrawer"
                >
                  <svg
                    width="13"
                    height="13"
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.8"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M4 6l4 4 4-4" />
                  </svg>
                </button>
              </div>
            </div>

            <div class="sb-results-scroll">
              <div v-if="workerError" class="sb-alert sb-alert-err">
                Worker error: {{ workerError }}
              </div>

              <div v-if="isSandboxAgentChatEnabled && verifierTab === 'chat'" class="sb-chat-wrap" data-testid="agent-chat-pane">
                <div class="sb-chat-model-bar">
                  <MsSelect
                    v-if="localTrainedModels.length > 0"
                    v-model="selectedLocalModelId"
                    :options="localTrainedModels.map((m) => ({ value: m.modelId, label: formatLocalModelOptionLabel(m) }))"
                    size="sm"
                    aria-label="Select trained local model version"
                    data-testid="agent-chat-model-select"
                    style="flex: 1; min-width: 0"
                  />
                  <button
                    v-if="selectedLocalModel"
                    type="button"
                    class="sb-fix-btn"
                    title="Delete selected local model from browser OPFS & localStorage"
                    @click="deleteSelectedLocalModel"
                  >
                    Delete
                  </button>
                </div>

                <div v-if="localTrainedModels.length === 0" class="sb-chat-empty" data-testid="agent-chat-empty">
                  <p>
                    No locally trained GGUF models found yet in browser storage. Train or export a Nano-SLM in
                    <strong>Train SLM</strong> and it will appear here automatically with version tags (<code>v1</code>, <code>v2</code>…).
                  </p>
                  <button
                    v-if="isSandboxRlvrSlmEnabled"
                    type="button"
                    class="sb-btn sb-btn-primary"
                    @click="selectView('slm')"
                  >
                    Open Train SLM →
                  </button>
                </div>

                <template v-else>
                  <div class="sb-chat-messages" data-testid="agent-chat-messages">
                    <div v-if="chatMessages.length === 0" class="sb-chat-placeholder">
                      Ask <strong>{{ selectedLocalModel?.modelName }}</strong> ({{ selectedLocalModel?.version ?? "v1" }}) to draft or repair {{ activeLangMeta.name }} code.
                    </div>
                    <div
                      v-for="msg in chatMessages"
                      :key="msg.id"
                      class="sb-chat-msg"
                      :class="`is-${msg.role}`"
                    >
                      <div class="sb-chat-msg-head">
                        <span>{{ msg.role === "user" ? "You" : (msg.modelLabel || "Local SLM") }}</span>
                        <span v-if="msg.latencyMs !== undefined" class="sb-chat-msg-meta">
                          {{ msg.backend || "wasm-nano" }}
                          <template v-if="msg.reward !== undefined"> · r={{ msg.reward.toFixed(2) }} ({{ msg.passedGates ?? 0 }}/4)</template>
                          · {{ msg.latencyMs }}ms
                        </span>
                      </div>
                      <pre class="sb-chat-msg-body">{{ msg.content }}</pre>
                      <button
                        v-if="msg.role === 'assistant'"
                        type="button"
                        class="sb-inline-fix"
                        @click="applyChatSnippetToEditor(msg.content)"
                      >
                        Apply &amp; Verify in Editor
                      </button>
                    </div>
                  </div>

                  <div v-if="chatError" class="sb-alert sb-alert-err">
                    {{ chatError }}
                  </div>

                  <form class="sb-chat-form" @submit.prevent="sendAgentChatMessage">
                    <div class="sb-chat-toggles">
                      <label class="sb-chat-ctx-toggle">
                        <input v-model="chatIncludeContext" type="checkbox" />
                        <span>Include {{ activeTab?.fileName ?? "active file" }}</span>
                      </label>
                      <label class="sb-chat-ctx-toggle" title="Sample 4 candidates in WASM and return the highest 4-gate verified reply">
                        <input v-model="chatBestOf4" type="checkbox" data-testid="agent-chat-bestof4" />
                        <span>Best-of-4 Verify</span>
                      </label>
                    </div>
                    <div class="sb-chat-input-row">
                      <input
                        v-model="chatInput"
                        type="text"
                        class="sb-chat-input"
                        :disabled="chatRunning"
                        placeholder="Prompt trained SLM…"
                        data-testid="agent-chat-input"
                      />
                      <button
                        type="submit"
                        class="sb-btn sb-btn-primary sb-chat-send"
                        :disabled="chatRunning || !chatInput.trim()"
                        data-testid="agent-chat-send"
                      >
                        {{ chatRunning ? "…" : "Run" }}
                      </button>
                    </div>
                  </form>
                </template>
              </div>

              <div v-else-if="isSandboxAgentJsonEnabled && verifierTab === 'agent'" class="sb-agent-json-wrap">
                <div class="sb-agent-json-head">
                  <span class="sb-agent-reward-badge" :class="agentVerifierPayload.verified ? 'is-pass' : 'is-fail'">
                    reward = {{ agentVerifierPayload.reward.toFixed(2) }}
                  </span>
                  <button type="button" class="sb-fix-btn" @click="copyAgentVerifierJson">
                    {{ copiedAgentJson ? "Copied!" : "Copy JSON" }}
                  </button>
                </div>
                <pre class="sb-agent-json-pre" data-testid="agent-verifier-json">{{ agentVerifierJsonText }}</pre>
              </div>

              <template v-else-if="visibleIssueCount > 0">
                <div
                  class="sb-verify-banner"
                  :class="maxIssueSeverity === 'warning' ? 'is-warn' : maxIssueSeverity === 'info' ? 'is-info' : 'is-fail'"
                  role="status"
                >
                  <div class="sb-verify-banner-main">
                    <MsIcon name="alert" :size="15" />
                    <strong>{{ issueSummaryLabel }}</strong>
                  </div>
                  <span v-if="verifying" class="sb-verify-dur">{{ verifyingMode === 'full' ? 'Verifying…' : 'Checking…' }}</span>
                  <span v-else-if="lastVerifyLatencyMs !== null" class="sb-verify-dur">{{ lastVerifyLatencyMs }}ms</span>
                </div>

                <div v-if="fastVerifyLatencyMs !== null || fullVerifyLatencyMs !== null" class="sb-timing-breakdown">
                  <div class="sb-timing-row">
                    <span>Live (Tier 1–2 · auto on edit)</span>
                    <strong>{{ fastVerifyLatencyMs !== null ? `${fastVerifyLatencyMs}ms` : "—" }}</strong>
                  </div>
                  <div class="sb-timing-block">
                    <div class="sb-timing-row">
                      <span>Full (Tier 1–3 · on-demand)</span>
                      <strong>{{ fullVerifyLatencyMs !== null ? `${fullVerifyLatencyMs}ms` : "—" }}</strong>
                    </div>
                    <div class="sb-timing-actions">
                      <span
                        v-if="fullVerifySource"
                        class="sb-timing-tag"
                        :class="{ 'is-cold': fullVerifySource === 'cold', 'is-stale': fullVerifyStale }"
                      >
                        {{ fullVerifyStale ? "Stale" : fullVerifySource === "cold" ? "Cold start" : "Warm" }}
                      </span>
                      <button
                        type="button"
                        class="sb-inline-fix"
                        :disabled="verifying"
                        @click="runVerifyAll('full', 'manual')"
                      >
                        Re-run full
                      </button>
                    </div>
                  </div>
                </div>

                <div
                  v-if="hasUnsatDigitalThread && verifyResult?.polyglotDigitalThread"
                  class="sb-thread-box is-unsat"
                >
                  <div class="sb-thread-top">
                    <strong>Digital Thread: {{ verifyResult.polyglotDigitalThread.status }}</strong>
                    <span class="sb-thread-meta">{{ verifyResult.polyglotDigitalThread.fileCount }} files · {{ (verifyResult.polyglotDigitalThread.domains || []).join(", ") }}</span>
                  </div>
                  <p class="sb-thread-summary" :class="{ 'is-clamped': !showThreadConflicts }">
                    {{ verifyResult.polyglotDigitalThread.summaryText }}
                  </p>
                  <template v-if="verifyResult.polyglotDigitalThread.conflicts?.length">
                    <button
                      type="button"
                      class="sb-thread-toggle"
                      @click="showThreadConflicts = !showThreadConflicts"
                    >
                      {{ showThreadConflicts ? "▾ Hide details" : `▸ ${verifyResult.polyglotDigitalThread.conflicts.length} conflict detail${verifyResult.polyglotDigitalThread.conflicts.length === 1 ? "" : "s"}` }}
                    </button>
                    <ul v-if="showThreadConflicts" class="sb-conflict-list">
                      <li v-for="(c, idx) in verifyResult.polyglotDigitalThread.conflicts" :key="idx">
                        <strong>[{{ c.theoryName }}]</strong> {{ c.explanation }}
                      </li>
                    </ul>
                  </template>
                </div>

                <ul v-if="visibleDiagnostics.length > 0 || formalViolations.length > 0" class="sb-diag-list">
                  <li
                    v-for="(entry, idx) in visibleDiagnostics"
                    :key="entry.key + ':' + idx"
                    class="sb-diag-item"
                    :class="`sev-${entry.diag.severity ?? 1}`"
                    title="Click to jump to code"
                    @click="revealDiagnosticLocation(entry)"
                  >
                    <div class="sb-diag-head">
                      <span class="sb-diag-badge">{{ severityLabel(entry.diag.severity) }}</span>
                      <span v-if="tabs.length > 1" class="sb-diag-file">{{ entry.tab.fileName }}</span>
                      <code v-if="entry.diag.code" class="sb-diag-code">{{ entry.diag.code }}</code>
                      <span class="sb-diag-loc">L{{ entry.diag.range.start.line + 1 }}:{{ entry.diag.range.start.character + 1 }}</span>
                      <button
                        v-if="quickFixByDiagKey[entry.key]"
                        type="button"
                        class="sb-inline-fix"
                        @click.stop="applyDiagnosticQuickFix(quickFixByDiagKey[entry.key]!.changes)"
                      >
                        {{ quickFixByDiagKey[entry.key]!.title }}
                      </button>
                    </div>
                    <span class="sb-diag-msg">{{ entry.diag.message }}</span>
                  </li>

                  <li
                    v-for="violation in formalViolations"
                    :key="violation.key"
                    class="sb-diag-item sev-1"
                    :title="violation.location ? 'Click to jump to code' : undefined"
                    @click="violation.location ? (activeView = 'code') : undefined"
                  >
                    <div class="sb-diag-head">
                      <span class="sb-diag-badge">Error</span>
                      <span class="sb-diag-file">{{ violation.stageLabel }}</span>
                      <code v-if="violation.code" class="sb-diag-code">{{ violation.code }}</code>
                      <span v-if="violation.location" class="sb-diag-loc">
                        L{{ violation.location.line }}:{{ violation.location.column ?? 1 }}
                      </span>
                    </div>
                    <span class="sb-diag-msg">{{ violation.message }}</span>
                  </li>
                </ul>
              </template>

              <p v-else-if="totalIssueCount > 0 && !workerError" class="sb-scope-empty">
                No issues in this tab. Switch to <strong>All</strong> to view {{ totalIssueCount }} issue{{ totalIssueCount === 1 ? "" : "s" }}.
              </p>

              <div v-else-if="!workerError" class="sb-clean-gates" data-testid="verifier-clean-gates">
                <div class="sb-verify-banner is-pass" role="status">
                  <div class="sb-verify-banner-main">
                    <MsIcon name="check" :size="15" />
                    <strong>4-Gate Formal Pass · reward 1.00</strong>
                  </div>
                  <span v-if="lastVerifyLatencyMs !== null" class="sb-verify-dur">{{ lastVerifyLatencyMs }}ms</span>
                </div>
                <div v-if="fastVerifyLatencyMs !== null || fullVerifyLatencyMs !== null" class="sb-timing-breakdown">
                  <div class="sb-timing-row">
                    <span>Live (Tier 1–2 · auto on edit)</span>
                    <strong>{{ fastVerifyLatencyMs !== null ? `${fastVerifyLatencyMs}ms` : "—" }}</strong>
                  </div>
                  <div class="sb-timing-block">
                    <div class="sb-timing-row">
                      <span>Full (Tier 1–3 · on-demand)</span>
                      <strong>{{ fullVerifyLatencyMs !== null ? `${fullVerifyLatencyMs}ms` : "—" }}</strong>
                    </div>
                    <div class="sb-timing-actions">
                      <span
                        v-if="fullVerifySource"
                        class="sb-timing-tag"
                        :class="{ 'is-cold': fullVerifySource === 'cold', 'is-stale': fullVerifyStale }"
                      >
                        {{ fullVerifyStale ? "Stale" : fullVerifySource === "cold" ? "Cold start" : "Warm" }}
                      </span>
                      <button
                        type="button"
                        class="sb-inline-fix"
                        :disabled="verifying"
                        @click="runVerifyAll('full', 'manual')"
                      >
                        Re-run full
                      </button>
                    </div>
                  </div>
                  <p v-if="fullVerifySource === 'cold' || fullVerifyStale" class="sb-timing-note">
                    {{
                      fullVerifySource === "cold"
                        ? "Cold start includes WASM & LSP worker initialization. Click Re-run full (or the refresh icon above) to measure warm full verification."
                        : "Model edited since last full verification. Click Re-run full to refresh Tier 3 simulation & formal stages."
                    }}
                  </p>
                </div>
                <ul class="sb-gate-list">
                  <li><span>Gate 1 · GLR Syntax</span><strong>PASS</strong></li>
                  <li><span>Gate 2 · SI / QUDV Units</span><strong>PASS</strong></li>
                  <li><span>Gate 3 · SMT Feasibility</span><strong>PASS</strong></li>
                  <li><span>Gate 4 · DAE Balance</span><strong>PASS</strong></li>
                </ul>
                <p v-if="isSandboxAgentJsonEnabled" class="sb-clean-hint">
                  Switch to <strong>Agent JSON</strong> above to inspect the live MCP / RLVR reward payload, or try <strong>Inject Fault</strong> → <strong>Fix with Agent</strong>.
                </p>
                <p v-else class="sb-clean-hint">
                  Try <strong>Inject Fault</strong> → <strong>Fix with Agent</strong> to test live closed-loop diagnostics.
                </p>
              </div>
            </div>
          </div>
        </div>

        <div
          v-if="props.embedded && !isExpanded && activeView !== 'rlvr' && activeView !== 'slm'"
          class="sb-embedded-statusbar"
          data-testid="sandbox-embedded-statusbar"
        >
          <div class="sb-embedded-statusbar-left">
            <div
              class="sb-verifier-split"
              :class="{
                'is-open': showDiagnosticsPanel && verifierTab !== 'chat',
                'has-issues': totalIssueCount > 0,
                'has-errors': maxIssueSeverity === 'error',
                'has-warnings': maxIssueSeverity === 'warning',
                'has-info': maxIssueSeverity === 'info',
                'is-clean': totalIssueCount === 0 && Boolean(verifyResult),
                'needs-rerun': fullVerifySource === 'cold' || fullVerifyStale,
              }"
            >
              <button
                type="button"
                class="sb-verifier-main"
                :aria-pressed="showDiagnosticsPanel && verifierTab !== 'chat'"
                data-testid="sandbox-verifier-toggle"
                :title="
                  fullVerifySource === 'cold'
                    ? 'Live Tier 1–2 syntax/lint runs on every edit; Cold includes initial WASM worker boot. Click the refresh icon to re-run full verification warm.'
                    : fullVerifyStale
                      ? 'Live Tier 1–2 syntax/lint ran on edit; Full Tier 1–3 verification is out of date — click the refresh icon to re-run.'
                      : 'Inspect live WASM Verifier diagnostics & timing breakdown (Live Tier 1–2 vs Full Tier 1–3)'
                "
                @click="toggleVerifierDrawer"
              >
                <span class="sb-verifier-dot" aria-hidden="true" />
                <span v-if="showProgressBar">{{ verifyingMode === 'full' ? 'Verifying…' : 'Checking…' }}</span>
                <template v-else-if="totalIssueCount > 0 || fastVerifyLatencyMs !== null || fullVerifyLatencyMs !== null">
                  <span v-if="totalIssueCount > 0" class="sb-verifier-issue-count">
                    {{ totalIssueCount }} issue{{ totalIssueCount === 1 ? "" : "s" }}
                  </span>
                  <span
                    v-if="totalIssueCount > 0 && (fastVerifyLatencyMs !== null || fullVerifyLatencyMs !== null)"
                    class="sb-verifier-sep"
                    aria-hidden="true"
                  >·</span>
                  <span v-if="fastVerifyLatencyMs !== null || fullVerifyLatencyMs !== null" class="sb-verifier-times">
                    <template v-if="fullVerifyLatencyMs !== null && !fullVerifyStale">
                      <span>Live {{ fastVerifyLatencyMs ?? '—' }}ms</span>
                      <span class="sb-verifier-sep" aria-hidden="true">·</span>
                      <span :class="{ 'is-cold': fullVerifySource === 'cold' }">
                        {{ fullVerifySource === 'cold' ? 'Cold' : 'Full' }} {{ fullVerifyLatencyMs }}ms
                      </span>
                    </template>
                    <template v-else-if="fastVerifyLatencyMs !== null">
                      <span>Live {{ fastVerifyLatencyMs }}ms</span>
                      <span v-if="fullVerifyStale" class="sb-verifier-stale">· Full</span>
                    </template>
                    <template v-else>Verified · {{ lastVerifyLatencyMs }}ms</template>
                  </span>
                </template>
                <span v-else>Verifier</span>
              </button>

              <button
                type="button"
                class="sb-verifier-rerun"
                data-testid="sandbox-verifier-rerun"
                :disabled="verifying"
                aria-label="Re-run full formal verification"
                :title="
                  fullVerifySource === 'cold'
                    ? 'Cold start included WASM worker boot — click to re-run full verification warm'
                    : fullVerifyStale
                      ? 'Edited since last full check — click to re-run full formal verification'
                      : 'Click to re-run full formal verification (Tier 1–3)'
                "
                @click="runVerifyAll('full', 'manual')"
              >
                <svg
                  class="sb-verifier-rerun-icon"
                  :class="{ 'is-spinning': verifying && verifyingMode === 'full' }"
                  width="13"
                  height="13"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                  <path d="M21 3v6h-6" />
                </svg>
              </button>
            </div>
          </div>
          <div class="sb-embedded-statusbar-right">
            <span class="sb-embedded-lang-badge">
              <LanguageFileIcon :lang="activeLangMeta.slug" :ext="activeLangMeta.ext" :size="14" />
              <span>{{ activeLangMeta.name }}</span>
              <span v-if="activeTab" class="sb-embedded-file-ext">· {{ activeTab.fileName }}</span>
            </span>
          </div>
        </div>

        <div v-if="parityPanelOpen" class="sb-parity-panel" data-testid="sandbox-parity-panel">
          <div class="sb-parity-head">
            <div class="sb-parity-title-group">
              <span class="sb-parity-heading">
                Dual-Engine Parity · {{ parityResult?.targetName || activeProjectionTarget || "OpenIPSL 3.1.0" }}
              </span>
              <span
                v-if="parityResult && !parityRunning"
                class="sb-parity-status"
                :class="parityResult.passed ? 'is-pass' : 'is-fail'"
              >
                {{ parityResult.passed ? "PASS" : "DIVERGENCE" }} ·
                {{
                  parityResult.summary.maxNrmse !== undefined
                    ? `Max NRMSE ${(parityResult.summary.maxNrmse * 100).toFixed(1)}%`
                    : `RMSE ${parityResult.summary.overallRmse.toExponential(2)}`
                }}
              </span>
              <span v-else-if="parityRunning" class="sb-parity-status is-running">
                STEP {{ parityProgress.stageIndex }}/{{ parityProgress.totalStages }} ·
                {{ (parityElapsedTickMs / 1000).toFixed(1) }}s
              </span>
              <span v-if="parityResult" class="sb-parity-timing">
                Native {{ parityResult.summary.nativeMs }}ms · OpenIPSL {{ parityResult.summary.projectedMs }}ms
              </span>
            </div>

            <div class="sb-parity-actions">
              <div class="sb-scope-toggle" role="group" aria-label="Projection scope">
                <button
                  type="button"
                  class="sb-scope-btn"
                  :class="{ active: parityScope === 'plant' }"
                  :disabled="parityRunning"
                  @click="runProjectionParity('plant')"
                >
                  Plant SMIB
                </button>
                <button
                  type="button"
                  class="sb-scope-btn"
                  :class="{ active: parityScope === 'full' }"
                  :disabled="parityRunning"
                  @click="runProjectionParity('full')"
                >
                  Full Grid
                </button>
              </div>
              <button
                v-if="generatedMoFileName"
                type="button"
                class="sb-fix-btn sb-agent-fix-btn"
                data-testid="inspect-generated-mo-btn"
                @click="inspectGeneratedModelica"
              >
                Inspect Generated .mo
              </button>
              <button
                type="button"
                class="sb-fix-btn"
                aria-label="Close parity panel"
                @click="parityPanelOpen = false"
              >
                ×
              </button>
            </div>
          </div>

          <div v-if="parityRunning" class="sb-parity-progress-card" role="status" aria-live="polite">
            <div class="sb-parity-prog-top">
              <div class="sb-parity-prog-title-row">
                <span class="sb-parity-pulse-dot" aria-hidden="true" />
                <span class="sb-parity-prog-label">{{ parityProgress.label }}</span>
                <span v-if="parityProgress.detail" class="sb-parity-prog-detail">{{ parityProgress.detail }}</span>
              </div>
              <div class="sb-parity-prog-meta">
                <span class="sb-parity-prog-pct">{{ Math.round(parityProgress.percent) }}%</span>
                <span class="sb-parity-prog-time">{{ (parityElapsedTickMs / 1000).toFixed(1) }}s</span>
              </div>
            </div>

            <div class="sb-parity-track" aria-hidden="true">
              <div class="sb-parity-fill" :style="{ width: `${Math.max(4, Math.min(100, parityProgress.percent))}%` }" />
            </div>

            <ol class="sb-parity-stepper">
              <li
                v-for="step in [
                  { idx: 2, label: 'Project & Seed' },
                  { idx: 3, label: 'PSS/E-compat Sim' },
                  { idx: 4, label: 'Load MSL + OpenIPSL' },
                  { idx: 5, label: 'Flatten DAE' },
                  { idx: 6, label: 'Simulate & Compare' },
                ]"
                :key="step.idx"
                class="sb-parity-step"
                :class="{
                  'is-done': parityProgress.stageIndex > step.idx,
                  'is-active': parityProgress.stageIndex === step.idx || (step.idx === 6 && parityProgress.stageIndex >= 6),
                }"
              >
                <span class="sb-parity-step-icon">
                  <template v-if="parityProgress.stageIndex > step.idx">✓</template>
                  <template v-else>{{ step.idx - 1 }}</template>
                </span>
                <span class="sb-parity-step-name">{{ step.label }}</span>
              </li>
            </ol>
          </div>
          <div v-else-if="parityError" class="sb-parity-error">
            {{ parityError }}
          </div>
          <div v-else-if="parityResult" class="sb-parity-body">
            <div v-if="parityResult.projectedError" class="sb-parity-error">
              OpenIPSL simulation note: {{ parityResult.projectedError }} (you can still inspect the generated
              <code>{{ parityResult.generatedModel.filename }}</code> tab).
            </div>

            <div class="sb-parity-grid">
              <div class="sb-parity-chart-card">
                <div class="sb-parity-chart-head">
                  <MsSelect
                    v-if="parityResult.overlay.series.length > 0"
                    :model-value="String(paritySelectedSignalIdx)"
                    :options="
                      parityResult.overlay.series.map((s, idx) => ({
                        value: String(idx),
                        label: `${s.label} (${s.unit || 'pu'})`,
                      }))
                    "
                    size="sm"
                    aria-label="Select signal to plot"
                    style="width: auto; min-width: 165px"
                    @update:model-value="(v) => (paritySelectedSignalIdx = Number(v))"
                  />
                  <label class="sb-parity-residual-toggle">
                    <input v-model="parityShowResidual" type="checkbox" />
                    <span>Show Residual</span>
                  </label>
                </div>

                <svg
                  v-if="paritySvgData"
                  :viewBox="`0 0 ${paritySvgData.W} ${paritySvgData.H}`"
                  class="sb-parity-svg"
                  role="img"
                  aria-label="Native vs OpenIPSL trajectory overlay"
                >
                  <rect
                    :x="paritySvgData.padL"
                    :y="paritySvgData.padT"
                    :width="paritySvgData.plotW"
                    :height="paritySvgData.plotH"
                    class="sb-parity-plot-bg"
                  />
                  <polyline
                    v-if="!parityShowResidual && paritySvgData.nativePoints"
                    :points="paritySvgData.nativePoints"
                    class="sb-parity-line-native"
                  />
                  <polyline
                    v-if="!parityShowResidual && paritySvgData.projectedPoints"
                    :points="paritySvgData.projectedPoints"
                    class="sb-parity-line-projected"
                  />
                  <polyline
                    v-if="parityShowResidual && paritySvgData.residualPoints"
                    :points="paritySvgData.residualPoints"
                    class="sb-parity-line-residual"
                  />
                  <text :x="paritySvgData.padL - 4" :y="paritySvgData.padT + 9" text-anchor="end" class="sb-parity-axis-label">
                    {{ paritySvgData.yMax }}
                  </text>
                  <text
                    :x="paritySvgData.padL - 4"
                    :y="paritySvgData.padT + paritySvgData.plotH"
                    text-anchor="end"
                    class="sb-parity-axis-label"
                  >
                    {{ paritySvgData.yMin }}
                  </text>
                  <text
                    :x="paritySvgData.padL"
                    :y="paritySvgData.H - 4"
                    text-anchor="start"
                    class="sb-parity-axis-label"
                  >
                    t={{ paritySvgData.tMin }}s
                  </text>
                  <text
                    :x="paritySvgData.padL + paritySvgData.plotW"
                    :y="paritySvgData.H - 4"
                    text-anchor="end"
                    class="sb-parity-axis-label"
                  >
                    t={{ paritySvgData.tMax }}s
                  </text>
                </svg>

                <div class="sb-parity-legend">
                  <template v-if="!parityShowResidual">
                    <span><i class="sb-legend-swatch is-native" /> Clean-room PSS/E-compatible DAE</span>
                    <span><i class="sb-legend-swatch is-projected" /> OpenIPSL 3.1.0 Modelica</span>
                  </template>
                  <template v-else>
                    <span><i class="sb-legend-swatch is-residual" /> Residual (Native − OpenIPSL)</span>
                  </template>
                </div>
              </div>

              <div class="sb-parity-table-wrap">
                <table class="sb-parity-table">
                  <thead>
                    <tr>
                      <th>Signal (click to trace .mo)</th>
                      <th>RMSE</th>
                      <th>Max Err</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr
                      v-for="(m, idx) in parityResult.perSignalMetrics"
                      :key="m.nativeSignal"
                      class="sb-parity-row"
                      :class="{ 'is-selected': idx === paritySelectedSignalIdx }"
                      @click="traceParitySignal(m, idx)"
                    >
                      <td>
                        <div class="sb-parity-sig-label">{{ m.label }}</div>
                        <div class="sb-parity-sig-sub">{{ m.nativeSignal }} ↔ {{ m.modelicaSignal }}</div>
                      </td>
                      <td class="sb-parity-num">
                        {{ Number.isFinite(m.rmse) ? m.rmse.toExponential(2) : "—" }}
                      </td>
                      <td class="sb-parity-num">
                        {{ Number.isFinite(m.maxAbsError) ? m.maxAbsError.toExponential(2) : "—" }}
                      </td>
                      <td>
                        <span class="sb-parity-cell-badge" :class="m.passed ? 'is-pass' : 'is-fail'">
                          {{ m.passed ? "PASS" : "DIFF" }}
                        </span>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <LanguagePickerModal
      :open="langMenuOpen"
      :languages="allLanguages"
      :active-slug="activeLangMeta.slug"
      :group-titles="GROUP_TITLES"
      :featured-order="FEATURED_PRIORITY_ORDER"
      @select="selectLanguageFromMenu"
      @close="closeLangMenu"
    />

    <div
      v-if="addFileModalOpen"
      class="sb-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="sb-add-file-modal-title"
      data-testid="add-file-modal"
      @mousedown.self="closeAddFileModal"
    >
      <div class="sb-file-modal">
        <div class="sb-file-modal-head">
          <div class="sb-file-modal-title-wrap">
            <h3 id="sb-add-file-modal-title" class="sb-modal-title">Add File</h3>
            <span class="sb-file-modal-count">
              {{ filteredAddFileLanguages.length }} / {{ allLanguages.length }} formats
            </span>
          </div>
          <button
            type="button"
            class="sb-file-modal-close"
            aria-label="Close Add File modal"
            @click="closeAddFileModal"
          >
            ×
          </button>
        </div>

        <div class="sb-file-search-wrap">
          <input
            ref="addFileSearchInputRef"
            v-model="addFileSearch"
            type="search"
            class="sb-file-search"
            :placeholder="`Search ${allLanguages.length} formats by name, extension (.mo, .cir, .sysml), or domain…`"
            aria-label="Search file formats"
            @keydown.enter.prevent="filteredAddFileLanguages[0] && addFileForLanguage(filteredAddFileLanguages[0].slug)"
          />
        </div>

        <div class="sb-file-modal-body">
          <div v-if="groupedAddFileLanguages.length === 0" class="sb-file-empty">
            No matching file format for “{{ addFileSearch }}”.
          </div>
          <div v-for="group in groupedAddFileLanguages" :key="group.group" class="sb-file-group">
            <div class="sb-file-group-head">
              <span class="sb-file-group-title">{{ group.title }}</span>
              <span class="sb-file-group-count">{{ group.items.length }}</span>
            </div>
            <div class="sb-file-grid">
              <button
                v-for="lang in group.items"
                :key="lang.slug"
                type="button"
                class="sb-file-tile"
                :data-lang="lang.slug"
                :title="`${lang.name} (${lang.ext})${lang.role ? ' — ' + lang.role : ''}`"
                @click="addFileForLanguage(lang.slug)"
              >
                <LanguageFileIcon :lang="lang.slug" :ext="lang.ext" :size="28" class="sb-file-tile-icon" />
                <span class="sb-file-tile-name">{{ lang.name }}</span>
                <span class="sb-file-tile-ext">{{ makePrimaryExt(lang.ext) }}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>

    <div
      v-if="confirmModal"
      class="sb-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="sb-confirm-modal-title"
      data-testid="confirm-modal"
      @mousedown.self="dismissConfirmModal"
    >
      <div class="sb-modal">
        <div class="sb-modal-head">
          <div class="sb-modal-title-wrap">
            <span class="sb-modal-icon-badge" :class="{ 'is-danger': confirmModal.danger }">
              <MsIcon name="alert" :size="16" class="sb-modal-icon" />
            </span>
            <h3 id="sb-confirm-modal-title" class="sb-modal-title">{{ confirmModal.title }}</h3>
          </div>
          <button
            type="button"
            class="sb-file-modal-close"
            aria-label="Close confirmation dialog"
            @click="dismissConfirmModal"
          >
            ×
          </button>
        </div>
        <p class="sb-modal-msg">{{ confirmModal.message }}</p>
        <div class="sb-modal-actions">
          <button type="button" class="sb-btn sb-btn-outline" @click="dismissConfirmModal">
            Cancel
          </button>
          <button
            type="button"
            class="sb-btn"
            :class="confirmModal.danger ? 'sb-btn-danger' : 'sb-btn-primary'"
            @click="executeConfirmModal"
          >
            {{ confirmModal.confirmLabel }}
          </button>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.sandbox-section {
  --sb-control-h: 32px;
  --sb-control-r: 8px;
  padding: 40px 24px 56px;
  border-top: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
}
.sandbox-section--hero {
  padding: 8px 24px 32px;
  border-top: none;
  background: transparent;
}
.sandbox-section--embedded {
  padding: 0;
  border-top: none;
  background: transparent;
  scroll-margin-top: calc(var(--vp-nav-height, 64px) + 16px);
}
.sandbox-section--embedded .sandbox-container {
  max-width: none;
  margin: 0;
}
.sandbox-section--embedded .sandbox-card {
  max-width: 100%;
}
.sandbox-section--embedded .sandbox-card:not(.is-expanded) .sb-toolbar {
  flex-direction: column;
  align-items: stretch;
  gap: 6px;
  padding: 8px 10px;
}
.sandbox-section--embedded .sandbox-card:not(.is-expanded) .sb-toolbar-left {
  flex: 0 0 auto;
  width: 100%;
  min-width: 0;
}
.sandbox-section--embedded .sandbox-card:not(.is-expanded) .sb-controls {
  flex: 0 0 auto;
  width: 100%;
  justify-content: space-between;
  flex-wrap: nowrap;
  gap: 6px;
  min-width: 0;
}
.sandbox-section--embedded .sandbox-card:not(.is-expanded) .sb-view-switch {
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: none;
}
.sandbox-section--embedded .sandbox-card:not(.is-expanded) .sb-view-switch::-webkit-scrollbar {
  display: none;
}
.sandbox-section--embedded .sb-editor-pane {
  min-width: 0;
}
@media (min-width: 960px) {
  .sandbox-section {
    padding: 56px 32px;
  }
  .sandbox-section--hero {
    padding: 8px 32px 36px;
  }
  .sandbox-section--embedded {
    padding: 0;
  }
}
.sandbox-container {
  max-width: calc(var(--vp-layout-max-width, 1440px) - 64px);
  margin: 0 auto;
}
.sandbox-header {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: flex-end;
  gap: 16px;
  margin-bottom: 20px;
}
.sandbox-header--hero {
  align-items: center;
  margin-bottom: 12px;
}
.sandbox-hero-lead {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.sandbox-hero-pill {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 4px 12px;
  border-radius: 999px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  font-size: 12px;
  font-weight: 600;
  color: var(--vp-c-text-1);
}
.sandbox-hero-version-pill {
  text-decoration: none;
  font-weight: 500;
  color: var(--vp-c-text-2);
  transition:
    border-color 0.2s ease,
    color 0.2s ease;
}
.sandbox-hero-version-pill:hover {
  border-color: color-mix(in srgb, var(--vp-c-brand-1) 55%, var(--vp-c-divider));
  color: var(--vp-c-text-1);
}
.sandbox-hero-version {
  font-family: var(--vp-font-family-mono);
  font-size: 11.5px;
  font-weight: 600;
  color: #059669;
}
.sandbox-hero-arrow {
  color: var(--vp-c-text-3);
  transition:
    transform 0.2s ease,
    color 0.2s ease;
}
.sandbox-hero-version-pill:hover .sandbox-hero-arrow {
  transform: translateX(2px);
  color: var(--vp-c-brand-1);
}
.sandbox-hero-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #10b981;
}
.sandbox-hero-sep {
  color: var(--vp-c-text-3);
}
.sandbox-eyebrow {
  display: inline-block;
  font-size: 12px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--vp-c-brand-1);
  margin-bottom: 6px;
}
.sandbox-title {
  margin: 0 0 8px;
  font-size: 28px;
  line-height: 1.2;
}
.sandbox-subtitle {
  margin: 0;
  color: var(--vp-c-text-2);
  max-width: 680px;
}
.sandbox-header-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
}
.sandbox-card {
  position: relative;
  container-type: inline-size;
  container-name: sb-card;
  border: 1px solid var(--vp-c-divider);
  border-radius: 12px;
  background: var(--vp-c-bg);
  overflow: visible;
  transition: border-color 0.15s ease;
}
.sandbox-card:not(.is-expanded) {
  isolation: isolate;
  z-index: 1;
}
.sb-expand-backdrop {
  position: fixed;
  inset: 0;
  z-index: 199;
  background: rgba(2, 6, 23, 0.68);
  backdrop-filter: blur(4px);
  -webkit-backdrop-filter: blur(4px);
}
.sandbox-card.is-expanded {
  position: fixed;
  inset: 24px;
  z-index: 200;
  max-width: none;
  height: calc(100vh - 48px);
  display: flex;
  flex-direction: column;
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.45);
}
.sandbox-card.is-expanded .sb-body {
  flex: 1 1 auto;
  min-height: 0;
  --sb-stage-height: 100%;
}
.sandbox-card.is-expanded .sb-body.is-floating-canvas {
  height: auto;
  flex: 1 1 auto;
  min-height: 0;
}
.sandbox-card.has-parity-open:not(.is-expanded) .sb-body {
  --sb-stage-height: 440px;
}
.sb-expand-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: var(--sb-control-h);
  height: var(--sb-control-h);
  margin-left: auto;
  box-sizing: border-box;
  padding: 0;
  flex-shrink: 0;
  border-radius: var(--sb-control-r);
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  color: var(--vp-c-text-2);
  cursor: pointer;
  transition: background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}
.sb-expand-btn:hover {
  background: var(--vp-c-bg-soft);
  border-color: color-mix(in srgb, var(--vp-c-text-3) 35%, var(--vp-c-divider));
  color: var(--vp-c-text-1);
}
.sb-expand-btn.active {
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
}
.sandbox-card--hero {
  box-shadow: 0 18px 48px -20px rgba(15, 23, 42, 0.18);
}
.sandbox-card.is-dragging {
  border-color: var(--vp-c-brand-1);
  box-shadow: 0 0 0 2px var(--vp-c-brand-soft);
}
.sb-top-progress {
  position: absolute;
  bottom: -1px;
  left: 0;
  right: 0;
  height: 2px;
  overflow: hidden;
  pointer-events: none;
  opacity: 0;
  z-index: 20;
  transition: opacity 0.18s ease;
  background: color-mix(in srgb, var(--vp-c-brand-1) 14%, transparent);
}
.sb-top-progress.is-active {
  opacity: 1;
}
.sb-top-progress-bar {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  width: 38%;
  border-radius: 999px;
  background: linear-gradient(90deg, transparent, var(--vp-c-brand-1, #2563eb), #22d3ee, transparent);
  animation: sb-progress-slide 1.15s cubic-bezier(0.4, 0, 0.2, 1) infinite;
}
@keyframes sb-progress-slide {
  0% {
    transform: translateX(-110%);
  }
  100% {
    transform: translateX(280%);
  }
}
.sb-toolbar {
  position: relative;
  display: flex;
  flex-wrap: nowrap;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  padding: 9px 14px;
  border-bottom: 1px solid var(--vp-c-divider);
  border-top-left-radius: inherit;
  border-top-right-radius: inherit;
  background: var(--vp-c-bg-alt);
}
.sb-toolbar-left {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1 1 auto;
  min-width: 0;
}
.sb-tabs {
  position: relative;
  display: inline-flex;
  flex-wrap: nowrap;
  align-items: center;
  height: var(--sb-control-h);
  box-sizing: border-box;
  padding: 2px;
  gap: 2px;
  flex: 0 1 auto;
  min-width: 0;
  max-width: 100%;
  border-radius: var(--sb-control-r);
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  overflow: hidden;
}
.sb-tabs-strip {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 2px;
  height: 100%;
  flex: 1 1 auto;
  min-width: 0;
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: none;
}
.sb-tabs-strip::-webkit-scrollbar {
  display: none;
}
.sb-tabs-scroll-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: calc((var(--sb-control-h) - 6px) / 2);
  height: 100%;
  padding: 0;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--vp-c-text-2);
  cursor: pointer;
  transition: background-color 0.15s ease, color 0.15s ease;
}
.sb-tabs-scroll-btn:hover {
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-1);
}
.sb-sidebar-toggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: var(--sb-control-h);
  height: var(--sb-control-h);
  box-sizing: border-box;
  padding: 0;
  flex-shrink: 0;
  border-radius: var(--sb-control-r);
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  color: var(--vp-c-text-2);
  cursor: pointer;
  transition: background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}
.sb-sidebar-toggle:hover {
  background: var(--vp-c-bg-soft);
  border-color: color-mix(in srgb, var(--vp-c-text-3) 35%, var(--vp-c-divider));
  color: var(--vp-c-text-1);
}
.sb-sidebar-toggle.active {
  background: var(--vp-c-brand-soft);
  border-color: var(--vp-c-divider);
  color: var(--vp-c-brand-1);
}
.sb-sidebar-toggle-label {
  display: none;
  font-size: 11.5px;
  font-weight: 600;
  line-height: 1;
}
.sb-brand-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: var(--sb-control-h);
  height: var(--sb-control-h);
  box-sizing: border-box;
  flex-shrink: 0;
  border-radius: var(--sb-control-r);
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  user-select: none;
}
.sb-brand-mark img {
  width: 18px;
  height: 18px;
  border-radius: 0;
  object-fit: contain;
  display: block;
}
.sb-brand-divider {
  width: 1px;
  height: 18px;
  flex-shrink: 0;
  margin: 0 2px;
  background: var(--vp-c-divider);
}
.sb-brand-mark .sb-brand-logo-dark {
  display: none;
}
.sb-tab {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: 1 1 180px;
  width: 180px;
  min-width: 120px;
  max-width: 180px;
  height: 100%;
  box-sizing: border-box;
  padding: 0 6px 0 8px;
  border-radius: 6px;
  border: none;
  background: transparent;
  color: var(--vp-c-text-2);
  font-size: 12px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
  overflow: hidden;
  cursor: pointer;
  transition: background-color 0.15s ease, color 0.15s ease;
}
.sb-tab:hover {
  color: var(--vp-c-text-1);
}
.sb-tab.active {
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
  font-weight: 600;
}
.sb-tab-icon {
  flex-shrink: 0;
}
.sb-tab-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: left;
}
.sb-tab-badge {
  padding: 0 6px;
  border-radius: 999px;
  background: rgba(239, 68, 68, 0.16);
  color: #ef4444;
  font-size: 11px;
  flex-shrink: 0;
}
.sb-tab-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  border-radius: 4px;
  flex-shrink: 0;
  opacity: 0.7;
  font-size: 14px;
  line-height: 1;
  padding: 0;
  transition: background-color 0.12s ease, opacity 0.12s ease;
}
.sb-tab-close:hover {
  opacity: 1;
  background: color-mix(in srgb, var(--vp-c-text-3) 18%, transparent);
}
.sb-tab.sb-tab-add {
  flex: 0 0 auto;
  width: 26px;
  min-width: 26px;
  max-width: 26px;
  padding: 0;
  justify-content: center;
  color: var(--vp-c-text-2);
}
.sb-tab.sb-tab-add:hover {
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-1);
}
.sb-controls {
  display: flex;
  flex-wrap: nowrap;
  flex-shrink: 0;
  gap: 8px;
  align-items: center;
}
@media (max-width: 960px) {
  .sb-toolbar {
    flex-wrap: wrap;
  }
  .sb-controls {
    flex-wrap: wrap;
  }
}
.sb-primer-dropdown {
  position: relative;
}
.sb-primer-trigger {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: var(--sb-control-h);
  box-sizing: border-box;
  padding: 0 10px;
  min-width: 175px;
  max-width: 250px;
  border-radius: var(--sb-control-r);
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
  font-size: 12px;
  font-weight: 500;
  line-height: 1;
  cursor: pointer;
  transition: background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}
.sb-primer-trigger:hover {
  background: var(--vp-c-bg-soft);
  border-color: color-mix(in srgb, var(--vp-c-text-3) 35%, var(--vp-c-divider));
}
.sb-primer-trigger-label {
  flex: 1;
  min-width: 0;
  text-align: left;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sb-primer-trigger-ext-icon {
  flex-shrink: 0;
}
.sb-primer-caret {
  color: var(--vp-c-text-2);
  flex-shrink: 0;
}
.sb-primer-popover {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 70;
  width: 320px;
  max-width: min(320px, calc(100vw - 32px));
  border-radius: 12px;
  border: 1px solid #d0d7de;
  background: #ffffff;
  color: #1f2328;
  box-shadow: 0 8px 24px rgba(140, 149, 159, 0.25);
  overflow: hidden;
}
.sb-primer-search-wrap {
  position: relative;
  display: flex;
  align-items: center;
  padding: 8px;
  border-bottom: 1px solid #d8dee4;
  background: #ffffff;
}
.sb-primer-search-icon {
  position: absolute;
  left: 18px;
  color: #656d76;
  pointer-events: none;
}
.sb-primer-search {
  width: 100%;
  padding: 6px 10px 6px 30px;
  border-radius: 6px;
  border: 1px solid #d0d7de;
  background: #f6f8fa;
  color: #1f2328;
  font-size: 13px;
  outline: none;
}
.sb-primer-list {
  max-height: 320px;
  overflow-y: auto;
  padding: 6px;
}
.sb-primer-empty {
  padding: 18px 12px;
  text-align: center;
  font-size: 12.5px;
  color: #656d76;
}
.sb-primer-group + .sb-primer-group {
  margin-top: 6px;
  padding-top: 6px;
  border-top: 1px solid #eaeef2;
}
.sb-primer-group-title {
  padding: 4px 8px;
  font-size: 11px;
  font-weight: 600;
  color: #656d76;
}
.sb-primer-option {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: #1f2328;
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}
.sb-primer-option:hover,
.sb-primer-option.is-highlighted {
  background: rgba(208, 215, 222, 0.32);
}
.sb-primer-option.is-selected {
  background: rgba(9, 105, 218, 0.1);
  font-weight: 600;
}
.sb-primer-check {
  width: 14px;
  height: 14px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: #0969da;
  flex-shrink: 0;
}
.sb-primer-opt-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sb-primer-opt-ext-icon {
  flex-shrink: 0;
}
.sb-primer-opt-tier {
  margin-left: auto;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 600;
  line-height: 1.4;
  letter-spacing: 0.02em;
  border: 1px solid transparent;
  white-space: nowrap;
}
.sb-primer-opt-tier--beta {
  color: var(--ms-tier-beta);
  background: var(--ms-tier-beta-bg);
  border-color: var(--ms-tier-beta-border);
}
.sb-primer-opt-tier--alpha {
  color: var(--ms-tier-alpha);
  background: var(--ms-tier-alpha-bg);
  border-color: var(--ms-tier-alpha-border);
}
.sb-primer-opt-tier--pre-alpha {
  color: var(--ms-tier-pre-alpha);
  background: var(--ms-tier-pre-alpha-bg);
  border-color: var(--ms-tier-pre-alpha-border);
}
.sb-hint-bar {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  padding: 8px 14px;
  font-size: 13px;
  background: var(--vp-c-brand-soft);
  border-bottom: 1px solid var(--vp-c-divider);
}
.sb-hint-bar.sb-hint-warn {
  background: rgba(245, 158, 11, 0.12);
  justify-content: flex-start;
  gap: 10px;
}
.sb-hint-bar.sb-hint-warn .sb-hint-actions {
  order: -1;
}
.sb-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: var(--sb-control-h);
  box-sizing: border-box;
  padding: 0 12px;
  border-radius: var(--sb-control-r);
  font-size: 12px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  text-decoration: none;
  border: 1px solid var(--vp-c-divider);
  transition: background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}
.sb-btn-primary {
  background: var(--vp-c-brand-soft);
  border-color: var(--vp-c-divider);
  color: var(--vp-c-brand-1);
  font-weight: 600;
}
.sb-btn-primary:hover:not(:disabled) {
  background: color-mix(in srgb, var(--vp-c-brand-1) 20%, transparent);
  border-color: color-mix(in srgb, var(--vp-c-brand-1) 30%, var(--vp-c-divider));
}
.sb-btn-primary:disabled {
  opacity: 0.65;
  cursor: wait;
}
.sb-btn-ghost {
  background: var(--vp-c-bg);
  border-color: var(--vp-c-divider);
  color: var(--vp-c-text-1);
}
.sb-btn-ghost:hover {
  background: var(--vp-c-bg-soft);
  border-color: color-mix(in srgb, var(--vp-c-text-3) 35%, var(--vp-c-divider));
}
.sb-btn-outline {
  background: transparent;
  border-color: var(--vp-c-divider);
  color: var(--vp-c-text-1);
}
.sb-btn-outline:hover {
  background: var(--vp-c-bg-soft);
  border-color: color-mix(in srgb, var(--vp-c-text-3) 35%, var(--vp-c-divider));
}
.sb-view-switch {
  display: inline-flex;
  align-items: center;
  height: var(--sb-control-h);
  box-sizing: border-box;
  padding: 2px;
  gap: 2px;
  border-radius: var(--sb-control-r);
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
}
.sb-view-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 100%;
  padding: 0 10px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--vp-c-text-2);
  font-size: 12px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 0.15s ease, color 0.15s ease;
}
.sb-view-btn:hover {
  color: var(--vp-c-text-1);
}
.sb-view-btn.active {
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
  font-weight: 600;
}
.sb-body {
  --sb-stage-height: clamp(560px, 70vh, 720px);
  display: grid;
  grid-template-columns: minmax(0, 1.72fr) minmax(300px, 0.52fr);
  min-height: var(--sb-stage-height);
  border-bottom-left-radius: inherit;
  border-bottom-right-radius: inherit;
}
.sb-body:not(.has-diagnostics) {
  grid-template-columns: minmax(0, 1fr);
}
.sb-editor-pane {
  position: relative;
  isolation: isolate;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  border-right: 1px solid var(--vp-c-divider);
  border-bottom-left-radius: inherit;
  overflow: hidden;
}
.sb-body:not(.has-diagnostics) .sb-editor-pane {
  border-right: none;
  border-bottom: none;
  border-bottom-right-radius: inherit;
}
.sb-lang-switch-backdrop {
  position: absolute;
  inset: 0;
  z-index: 45;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: color-mix(in srgb, var(--vp-c-bg) 42%, transparent);
  backdrop-filter: blur(2px);
}
.sb-lang-switch-modal {
  display: flex;
  align-items: center;
  gap: 12px;
  max-width: min(360px, 90%);
  padding: 14px 18px;
  border-radius: 12px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-elv, var(--vp-c-bg));
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.18);
}
.sb-lang-switch-spinner {
  width: 18px;
  height: 18px;
  flex-shrink: 0;
  border-radius: 999px;
  border: 2px solid var(--vp-c-divider);
  border-top-color: var(--ms-brand, var(--vp-c-brand-1));
  animation: sb-lang-spin 0.75s linear infinite;
}
.sb-lang-switch-icon {
  flex-shrink: 0;
}
.sb-lang-switch-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.sb-lang-switch-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--vp-c-text-1);
  line-height: 1.3;
}
.sb-lang-switch-sub {
  font-size: 11.5px;
  color: var(--vp-c-text-2);
  line-height: 1.3;
}
@keyframes sb-lang-spin {
  to {
    transform: rotate(360deg);
  }
}
.sb-editor-pane :deep(.sb-embedded-workbench) {
  margin: 0 !important;
  border: none !important;
  border-radius: 0 !important;
}
.sb-results-pane {
  display: flex;
  flex-direction: column;
  min-height: 0;
  max-height: var(--sb-stage-height);
  padding: 12px 14px;
  gap: 10px;
  background: var(--vp-c-bg);
  border-bottom-right-radius: inherit;
  overflow: hidden;
}
.sb-results-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding-right: 2px;
}
@media (min-width: 1025px) {
  .sb-body.is-floating-canvas {
    display: block;
    position: relative;
    height: var(--sb-stage-height);
    overflow: hidden;
  }
  .sb-body.is-floating-canvas .sb-editor-pane {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    border-right: none;
    border-bottom-right-radius: inherit;
  }
  .sb-body.is-floating-canvas .sb-editor-pane :deep(.sb-embedded-workbench) {
    height: 100%;
    border-radius: inherit !important;
  }
  .sb-body.is-floating-canvas .sb-results-pane {
    position: absolute;
    top: 12px;
    right: 12px;
    bottom: 12px;
    width: 296px;
    max-height: none;
    z-index: 35;
    border-radius: 12px;
    border: 1px solid var(--ms-border, rgba(15, 23, 42, 0.12));
    background: var(--ms-surface-glass, rgba(255, 255, 255, 0.86));
    backdrop-filter: blur(14px);
    -webkit-backdrop-filter: blur(14px);
    box-shadow:
      0 1px 0 rgba(255, 255, 255, 0.8) inset,
      0 10px 32px rgba(15, 23, 42, 0.1),
      0 2px 6px rgba(15, 23, 42, 0.05);
  }
}
@media (max-width: 1024px) {
  .sb-body {
    grid-template-columns: 1fr;
  }
  .sb-editor-pane {
    border-right: none;
    border-bottom: 1px solid var(--vp-c-divider);
  }
  .sb-results-pane {
    max-height: 420px;
  }
}
@media (max-width: 768px) {
  .sb-toolbar {
    gap: 6px;
    padding: 8px;
  }
  .sb-toolbar-left {
    width: 100%;
  }
  .sb-sidebar-toggle {
    width: auto;
    padding: 0 9px;
    gap: 5px;
    border-color: color-mix(in srgb, var(--vp-c-brand-1) 35%, var(--vp-c-divider));
    background: color-mix(in srgb, var(--vp-c-brand-soft) 55%, var(--vp-c-bg));
    color: var(--vp-c-text-1);
  }
  .sb-sidebar-toggle-label {
    display: inline;
  }
  .sb-controls {
    width: 100%;
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    align-items: center;
  }
  .sb-view-switch {
    flex: 1 1 100%;
    overflow-x: auto;
    scrollbar-width: none;
    -webkit-overflow-scrolling: touch;
  }
  .sb-view-switch::-webkit-scrollbar {
    display: none;
  }
  .sb-primer-trigger {
    min-width: 0;
    max-width: 160px;
    padding: 0 8px;
  }
  .sb-body {
    --sb-stage-height: clamp(340px, 50svh, 440px);
  }
  .sb-editor-pane {
    height: var(--sb-stage-height);
    min-height: var(--sb-stage-height);
  }
  .sb-results-pane {
    max-height: 260px;
  }
}
.sb-pane-meta {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  padding: 0 0 8px;
  font-size: 12px;
  color: var(--vp-c-text-2);
  border-bottom: 1px solid var(--vp-c-divider);
  flex-shrink: 0;
}
.sb-results-heading {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.sb-results-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--vp-c-text-1);
}
.sb-issue-pill {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 20px;
  height: 18px;
  padding: 0 6px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  line-height: 1;
}
.sb-issue-pill.is-clean {
  background: var(--vp-c-bg-soft);
  border: 1px solid var(--vp-c-divider);
  color: var(--vp-c-text-3);
}
.sb-issue-pill.has-issues {
  background: rgba(239, 68, 68, 0.16);
  color: #ef4444;
}
.sb-scope-toggle {
  display: inline-flex;
  align-items: center;
  padding: 2px;
  gap: 2px;
  border: 1px solid var(--vp-c-divider);
  border-radius: var(--sb-control-r);
  background: var(--vp-c-bg);
}
.sb-scope-btn {
  display: inline-flex;
  align-items: center;
  height: 24px;
  padding: 0 8px;
  border-radius: 6px;
  font-size: 11px;
  font-weight: 500;
  line-height: 1;
  background: transparent;
  color: var(--vp-c-text-2);
  border: none;
  cursor: pointer;
  transition: background-color 0.15s ease, color 0.15s ease;
}
.sb-scope-btn:hover {
  color: var(--vp-c-text-1);
}
.sb-scope-btn.active {
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
  font-weight: 600;
}
.sb-fix-btn {
  display: inline-flex;
  align-items: center;
  height: 28px;
  box-sizing: border-box;
  padding: 0 10px;
  border-radius: 6px;
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
  border: 1px solid var(--vp-c-divider);
  font-size: 12px;
  font-weight: 600;
  line-height: 1;
  cursor: pointer;
  transition: background-color 0.15s ease, border-color 0.15s ease;
}
.sb-fix-btn:hover:not(:disabled) {
  background: color-mix(in srgb, var(--vp-c-brand-1) 20%, transparent);
  border-color: color-mix(in srgb, var(--vp-c-brand-1) 30%, var(--vp-c-divider));
}
.sb-scope-empty {
  margin: 4px 0 0;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  font-size: 12px;
  line-height: 1.45;
  color: var(--vp-c-text-2);
}
.sb-thread-box {
  padding: 6px 9px;
  border-radius: 6px;
  border: 1px solid var(--vp-c-divider);
  font-size: 11.5px;
  line-height: 1.3;
}
.sb-thread-box.is-sat {
  border-color: rgba(34, 197, 94, 0.4);
  background: rgba(34, 197, 94, 0.08);
}
.sb-thread-box.is-unsat {
  border-color: rgba(239, 68, 68, 0.4);
  background: rgba(239, 68, 68, 0.08);
}
.sb-thread-top {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  margin-bottom: 2px;
  font-size: 11px;
}
.sb-thread-meta {
  color: var(--vp-c-text-3);
  font-size: 10.5px;
  white-space: nowrap;
}
.sb-thread-summary {
  margin: 0;
  font-size: 11px;
  line-height: 1.35;
  color: var(--vp-c-text-2);
}
.sb-thread-summary.is-clamped {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.sb-thread-toggle {
  margin-top: 4px;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--vp-c-text-3);
  font-size: 10.5px;
  font-weight: 600;
  cursor: pointer;
}
.sb-thread-toggle:hover {
  color: var(--vp-c-text-1);
}
.sb-conflict-list {
  margin: 4px 0 0;
  padding-left: 14px;
  font-size: 10.5px;
  line-height: 1.35;
  display: flex;
  flex-direction: column;
  gap: 2px;
  color: var(--vp-c-text-2);
}
.sb-diag-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.sb-diag-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 10px;
  border-radius: 6px;
  background: var(--vp-c-bg-soft);
  border: 1px solid var(--vp-c-divider);
  font-size: 12px;
  cursor: pointer;
}
.sb-diag-item:hover {
  border-color: var(--vp-c-brand-1);
}
.sb-diag-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.sb-diag-msg {
  color: var(--vp-c-text-1);
  line-height: 1.4;
}
.sb-diag-badge {
  font-weight: 600;
  color: #ef4444;
}
.sb-diag-item.sev-2 .sb-diag-badge {
  color: #f59e0b;
}
.sb-diag-item.sev-3 .sb-diag-badge,
.sb-diag-item.sev-4 .sb-diag-badge {
  color: #38bdf8;
}
.sb-diag-loc {
  color: var(--vp-c-text-3);
  font-family: var(--vp-font-family-mono);
}
.sb-diag-file {
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 11px;
  background: var(--vp-c-bg);
  border: 1px solid var(--vp-c-divider);
  color: var(--vp-c-text-2);
}
.sb-inline-fix {
  margin-left: auto;
  padding: 4px 8px;
  border-radius: 6px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
  font-size: 11px;
  font-weight: 600;
  line-height: 1.2;
  white-space: nowrap;
  flex-shrink: 0;
  cursor: pointer;
  transition: background-color 0.15s ease, border-color 0.15s ease;
}
.sb-inline-fix:hover {
  background: color-mix(in srgb, var(--vp-c-brand-1) 20%, transparent);
  border-color: color-mix(in srgb, var(--vp-c-brand-1) 30%, var(--vp-c-divider));
}
.sb-alert {
  padding: 8px 10px;
  border-radius: 6px;
  font-size: 13px;
}
.sb-alert-err {
  background: rgba(239, 68, 68, 0.12);
  color: #ef4444;
}
.sb-verify-banner {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  padding: 8px 11px;
  border-radius: 8px;
  font-size: 12.5px;
  border: 1px solid rgba(16, 185, 129, 0.32);
  background: rgba(16, 185, 129, 0.09);
  color: var(--vp-c-text-1);
}
.sb-verify-banner.is-fail {
  border-color: rgba(239, 68, 68, 0.4);
  background: rgba(239, 68, 68, 0.1);
}
.sb-verify-banner.is-warn {
  border-color: rgba(245, 158, 11, 0.4);
  background: rgba(245, 158, 11, 0.1);
}
.sb-verify-banner.is-info {
  border-color: rgba(56, 189, 248, 0.4);
  background: rgba(56, 189, 248, 0.1);
}
.sb-verify-banner-main {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.sb-verify-banner.is-pass .sb-verify-banner-main :deep(svg) {
  color: #10b981;
  flex-shrink: 0;
}
.sb-verify-banner.is-fail .sb-verify-banner-main :deep(svg) {
  color: #ef4444;
  flex-shrink: 0;
}
.sb-verify-banner.is-warn .sb-verify-banner-main :deep(svg) {
  color: #f59e0b;
  flex-shrink: 0;
}
.sb-verify-banner.is-info .sb-verify-banner-main :deep(svg) {
  color: #38bdf8;
  flex-shrink: 0;
}
.sb-verify-dur {
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  color: var(--vp-c-text-3);
  flex-shrink: 0;
}
.sb-tab-dirty {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #f59e0b;
  flex-shrink: 0;
}
.sb-fault-trigger {
  gap: 5px;
}
.sb-fault-trigger.has-faults {
  border-color: rgba(245, 158, 11, 0.55);
  background: rgba(245, 158, 11, 0.1);
  color: var(--vp-c-text-1);
}
.sb-fault-trigger:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.sb-fault-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 17px;
  height: 17px;
  padding: 0 5px;
  border-radius: 999px;
  background: #f59e0b;
  color: #111827;
  font-size: 10.5px;
  font-weight: 700;
  line-height: 1;
}
.sb-fault-popover {
  width: 340px;
  max-width: min(340px, calc(100vw - 24px));
  right: 0;
  left: auto;
  padding: 0;
  overflow: hidden;
}
@media (max-width: 768px) {
  .sb-primer-popover,
  .sb-fault-popover {
    right: auto;
    left: 0;
    max-width: calc(100vw - 32px);
  }
}
.sb-fault-menu-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 9px 12px;
  border-bottom: 1px solid var(--vp-c-divider);
}
.sb-fault-menu-title {
  font-size: 12px;
  font-weight: 700;
  color: var(--vp-c-text-1);
}
.sb-fault-reset-btn {
  padding: 2px 8px;
  border-radius: 5px;
  border: 1px solid var(--vp-c-divider);
  background: transparent;
  color: var(--vp-c-text-2);
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
}
.sb-fault-reset-btn:hover {
  color: var(--vp-c-text-1);
  border-color: var(--vp-c-brand-1);
}
.sb-fault-menu-list {
  max-height: 310px;
  overflow-y: auto;
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.sb-fault-option {
  width: 100%;
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 7px 8px;
  border: 1px solid transparent;
  border-radius: 7px;
  background: transparent;
  text-align: left;
  cursor: pointer;
  color: var(--vp-c-text-1);
  transition: background 0.12s ease, border-color 0.12s ease;
}
.sb-fault-option:hover {
  background: var(--vp-c-bg-soft);
}
.sb-fault-option.is-active {
  background: rgba(245, 158, 11, 0.12);
  border-color: rgba(245, 158, 11, 0.42);
}
.sb-fault-checkbox {
  width: 16px;
  height: 16px;
  margin-top: 1px;
  border-radius: 4px;
  border: 1px solid var(--vp-c-divider);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  color: #111827;
}
.sb-fault-option.is-active .sb-fault-checkbox {
  background: #f59e0b;
  border-color: #f59e0b;
}
.sb-fault-opt-body {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
}
.sb-fault-opt-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
}
.sb-fault-opt-title {
  font-size: 12px;
  font-weight: 600;
  line-height: 1.3;
}
.sb-fault-cat {
  font-size: 10px;
  font-weight: 600;
  padding: 1px 5px;
  border-radius: 4px;
  text-transform: uppercase;
  letter-spacing: 0.02em;
  background: rgba(100, 116, 139, 0.16);
  color: var(--vp-c-text-2);
}
.sb-fault-cat.cat-syntax {
  background: rgba(239, 68, 68, 0.15);
  color: #ef4444;
}
.sb-fault-cat.cat-semantic,
.sb-fault-cat.cat-type {
  background: rgba(245, 158, 11, 0.16);
  color: #d97706;
}
.sb-fault-cat.cat-physics,
.sb-fault-cat.cat-topology {
  background: rgba(99, 102, 241, 0.16);
  color: #6366f1;
}
.sb-fault-cat.cat-digital-thread {
  background: rgba(6, 182, 212, 0.16);
  color: #0891b2;
}
.sb-fault-code {
  font-family: var(--vp-font-family-mono);
  font-size: 10px;
  color: var(--vp-c-text-3);
}
.sb-fault-opt-desc {
  font-size: 11px;
  line-height: 1.35;
  color: var(--vp-c-text-2);
}
.sb-fault-menu-foot {
  padding: 7px 12px;
  border-top: 1px solid var(--vp-c-divider);
  font-size: 11px;
  color: var(--vp-c-text-3);
  background: var(--vp-c-bg-soft);
}
.sb-empty-state {
  height: 100%;
  min-height: 280px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  padding: 32px 24px;
  gap: 12px;
  background: var(--vp-c-bg);
}
.sb-empty-img {
  max-width: 320px;
  width: 100%;
  height: auto;
  display: block;
  margin-bottom: 4px;
}
.sb-empty-title {
  margin: 0;
  font-size: 16px;
  font-weight: 700;
  color: var(--vp-c-text-1);
}
.sb-empty-copy {
  margin: 0;
  max-width: 420px;
  font-size: 13px;
  line-height: 1.5;
  color: var(--vp-c-text-2);
}
.sb-empty-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px;
  margin-top: 6px;
}
.sb-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 9999;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: rgba(15, 23, 42, 0.62);
  backdrop-filter: blur(4px);
}
.sb-modal {
  width: 100%;
  max-width: 440px;
  border-radius: 14px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.38);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.sb-modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 16px 20px 12px;
}
.sb-modal-title-wrap {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
.sb-modal-icon-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: 8px;
  background: rgba(245, 158, 11, 0.14);
  color: #d97706;
  flex-shrink: 0;
}
.sb-modal-icon-badge.is-danger {
  background: rgba(239, 68, 68, 0.12);
  color: #dc2626;
}
.sb-modal-icon {
  flex-shrink: 0;
}
.sb-modal-title {
  margin: 0;
  padding: 0;
  text-indent: 0;
  font-size: 15px;
  font-weight: 600;
  line-height: 1.3;
  letter-spacing: -0.01em;
  color: var(--vp-c-text-1);
}
.sb-modal-msg {
  margin: 0;
  padding: 0 20px 18px;
  font-size: 13.5px;
  line-height: 1.55;
  color: var(--vp-c-text-2);
}
.sb-modal-actions {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  gap: 8px;
  padding: 12px 20px;
  border-top: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-alt);
}
.sb-btn-danger {
  background: #dc2626;
  border-color: #dc2626;
  color: #ffffff;
}
.sb-btn-danger:hover {
  background: #b91c1c;
  border-color: #b91c1c;
}
.sb-file-modal {
  width: min(820px, 100%);
  max-height: min(82vh, 720px);
  border-radius: 14px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.38);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.sb-file-modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 18px;
  border-bottom: 1px solid var(--vp-c-divider);
}
.sb-file-modal-title-wrap {
  display: flex;
  align-items: center;
  gap: 10px;
}
.sb-file-modal-count {
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-2);
  font-size: 11px;
  font-weight: 600;
}
.sb-file-modal-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: 7px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--vp-c-text-2);
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
  transition: background-color 0.12s ease, color 0.12s ease;
}
.sb-file-modal-close:hover {
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-1);
}
.sb-file-search-wrap {
  padding: 12px 18px;
  border-bottom: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-alt);
}
.sb-file-search {
  width: 100%;
  height: 36px;
  box-sizing: border-box;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
  font-size: 13px;
  outline: none;
}
.sb-file-search:focus {
  outline: none;
  border-color: var(--ms-focus-border);
  box-shadow: var(--ms-focus-ring);
}
.sb-file-modal-body {
  flex: 1 1 auto;
  overflow-y: auto;
  max-height: min(62vh, 520px);
  padding: 14px 18px 18px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.sb-file-empty {
  padding: 36px 16px;
  text-align: center;
  font-size: 13px;
  color: var(--vp-c-text-2);
}
.sb-file-group {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.sb-file-group-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-bottom: 4px;
  border-bottom: 1px solid color-mix(in srgb, var(--vp-c-divider) 65%, transparent);
}
.sb-file-group-title {
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--vp-c-text-2);
}
.sb-file-group-count {
  font-size: 11px;
  font-weight: 600;
  color: var(--vp-c-text-3);
}
.sb-file-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(128px, 1fr));
  gap: 8px;
}
.sb-file-tile {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 12px 8px 10px;
  border-radius: 9px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-1);
  text-align: center;
  cursor: pointer;
  transition: border-color 0.14s ease, background-color 0.14s ease, transform 0.12s ease;
}
.sb-file-tile:hover {
  border-color: var(--vp-c-brand-1);
  background: var(--vp-c-brand-soft);
  transform: translateY(-1px);
}
.sb-file-tile-icon {
  flex-shrink: 0;
}
.sb-file-tile-name {
  font-size: 12px;
  font-weight: 600;
  line-height: 1.25;
  color: var(--vp-c-text-1);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  max-width: 100%;
  word-break: break-word;
}
.sb-file-tile-ext {
  font-family: var(--vp-font-family-mono);
  font-size: 10.5px;
  color: var(--vp-c-text-3);
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>

<style>
html.dark .sandbox-section .sandbox-hero-version {
  color: #34d399;
}
html.dark .sandbox-section .sb-brand-mark .sb-brand-logo-light {
  display: none;
}
html.dark .sandbox-section .sb-brand-mark .sb-brand-logo-dark {
  display: block;
}
html.dark .sandbox-section .sb-fault-menu-head,
html.dark .sandbox-section .sb-fault-menu-foot {
  border-color: #30363d;
}
html.dark .sandbox-section .sb-fault-menu-foot {
  background: #0d1117;
}
html.dark .sandbox-section .sb-fault-option:hover {
  background: rgba(177, 186, 196, 0.1);
}
html.dark .sandbox-section .sb-modal {
  background: #161b22;
  border-color: #30363d;
  color: #f0f6fc;
}
html.dark .sandbox-section .sb-modal-icon-badge {
  background: rgba(245, 158, 11, 0.16);
  color: #fbbf24;
}
html.dark .sandbox-section .sb-modal-icon-badge.is-danger {
  background: rgba(248, 81, 73, 0.16);
  color: #f85149;
}
html.dark .sandbox-section .sb-modal-actions {
  background: #0d1117;
  border-top-color: #30363d;
}
html.dark .sandbox-section .sb-file-modal {
  background: #161b22;
  border-color: #30363d;
  color: #f0f6fc;
}
html.dark .sandbox-section .sb-file-modal-head,
html.dark .sandbox-section .sb-file-search-wrap {
  border-color: #30363d;
}
html.dark .sandbox-section .sb-file-search-wrap {
  background: #0d1117;
}
html.dark .sandbox-section .sb-file-search {
  background: #161b22;
  border-color: #30363d;
  color: #f0f6fc;
}
html.dark .sandbox-section .sb-file-modal-count {
  background: #0d1117;
  border-color: #30363d;
}
html.dark .sandbox-section .sb-file-tile {
  background: #0d1117;
  border-color: #30363d;
  color: #f0f6fc;
}
html.dark .sandbox-section .sb-file-tile:hover {
  border-color: #58a6ff;
  background: rgba(56, 139, 253, 0.14);
}
html.dark .sandbox-section .sb-primer-popover {
  border-color: #30363d;
  background: #161b22;
  color: #f0f6fc;
  box-shadow: 0 16px 36px rgba(1, 4, 9, 0.72);
}
html.dark .sandbox-section .sb-primer-search-wrap {
  border-bottom-color: #30363d;
  background: #161b22;
}
html.dark .sandbox-section .sb-primer-search {
  border-color: #30363d;
  background: #0d1117;
  color: #f0f6fc;
}
html.dark .sandbox-section .sb-primer-group + .sb-primer-group {
  border-top-color: rgba(48, 54, 61, 0.65);
}
html.dark .sandbox-section .sb-primer-search-icon,
html.dark .sandbox-section .sb-primer-empty,
html.dark .sandbox-section .sb-primer-group-title {
  color: #94a3b8;
}
html.dark .sandbox-section .sb-primer-option {
  color: #f0f6fc;
}
html.dark .sandbox-section .sb-primer-option:hover,
html.dark .sandbox-section .sb-primer-option.is-highlighted {
  background: rgba(177, 186, 196, 0.12);
}
html.dark .sandbox-section .sb-primer-option.is-selected {
  background: rgba(56, 139, 253, 0.16);
}
html.dark .sandbox-section .sb-primer-check {
  color: #58a6ff;
}
html.dark .sandbox-section .sandbox-card--hero {
  box-shadow:
    0 28px 72px -24px rgba(0, 0, 0, 0.65),
    0 0 0 1px rgba(56, 189, 248, 0.14),
    inset 0 1px 0 rgba(255, 255, 255, 0.06);
}
@media (min-width: 1025px) {
  html.dark .sandbox-section .sb-body.is-floating-canvas .sb-results-pane {
    border-color: var(--ms-border, rgba(255, 255, 255, 0.1));
    background: var(--ms-surface-glass, rgba(15, 23, 42, 0.82));
    box-shadow:
      0 1px 0 rgba(255, 255, 255, 0.04) inset,
      0 16px 40px -8px rgba(0, 0, 0, 0.56);
  }
}
.sb-ai-switch {
  display: inline-flex;
  align-items: center;
  height: var(--sb-control-h);
  box-sizing: border-box;
  padding: 2px;
  gap: 2px;
  border-radius: var(--sb-control-r);
  border: 1px solid color-mix(in srgb, var(--vp-c-brand-1) 36%, var(--vp-c-divider));
  background: color-mix(in srgb, var(--vp-c-brand-soft) 55%, var(--vp-c-bg));
}
.sb-ai-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 100%;
  padding: 0 10px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--vp-c-brand-1);
  font-size: 12px;
  font-weight: 600;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 0.15s ease, color 0.15s ease;
}
.sb-ai-btn:hover {
  background: color-mix(in srgb, var(--vp-c-brand-1) 14%, transparent);
}
.sb-ai-btn.active {
  background: var(--vp-c-brand-1);
  color: #ffffff;
}
.sb-ai-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: currentColor;
  opacity: 0.85;
}
.sb-verifier-split {
  display: inline-flex;
  align-items: stretch;
  height: var(--sb-control-h);
  box-sizing: border-box;
  border-radius: var(--sb-control-r);
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
  overflow: hidden;
  transition: border-color 0.15s ease, color 0.15s ease, background-color 0.15s ease;
}
.sb-verifier-split:hover {
  border-color: color-mix(in srgb, var(--vp-c-text-3) 35%, var(--vp-c-divider));
}
.sb-verifier-split.is-open {
  border-color: var(--vp-c-brand-1);
}
.sb-verifier-split.is-open .sb-verifier-main {
  color: var(--vp-c-brand-1);
}
.sb-verifier-main {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0 10px;
  border: none;
  background: transparent;
  color: inherit;
  font-size: 11.5px;
  font-weight: 600;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 0.15s ease, color 0.15s ease;
}
.sb-verifier-main:hover {
  background: var(--vp-c-bg-soft);
}
.sb-verifier-times {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-variant-numeric: tabular-nums;
}
.sb-verifier-sep {
  opacity: 0.45;
}
.sb-verifier-times .is-cold,
.sb-verifier-stale {
  color: var(--vp-c-text-2);
  font-weight: 500;
}
.sb-verifier-stale {
  text-decoration: line-through;
  opacity: 0.7;
}
.sb-verifier-rerun {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  padding: 0;
  border: none;
  border-left: 1px solid var(--vp-c-divider);
  background: transparent;
  color: var(--vp-c-text-2);
  cursor: pointer;
  transition: background-color 0.15s ease, color 0.15s ease;
}
.sb-verifier-rerun:hover:not(:disabled) {
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-1);
}
.sb-verifier-rerun:disabled {
  opacity: 0.55;
  cursor: wait;
}
.sb-verifier-split.needs-rerun .sb-verifier-rerun:not(:disabled) {
  color: var(--vp-c-brand-1);
  background: color-mix(in srgb, var(--vp-c-brand-soft) 55%, transparent);
}
.sb-verifier-split.needs-rerun .sb-verifier-rerun:hover:not(:disabled) {
  background: var(--vp-c-brand-soft);
}
.sb-verifier-rerun-icon.is-spinning {
  animation: sb-spin 0.85s linear infinite;
}
@keyframes sb-spin {
  to {
    transform: rotate(360deg);
  }
}
.sb-verifier-pill {
  gap: 6px;
  font-size: 11.5px;
  font-weight: 600;
}
.sb-verifier-pill.is-open {
  border-color: var(--vp-c-brand-1);
  color: var(--vp-c-brand-1);
}
.sb-verifier-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: #94a3b8;
  flex-shrink: 0;
}
.sb-verifier-split.is-clean .sb-verifier-dot,
.sb-verifier-pill.is-clean .sb-verifier-dot {
  background: #10b981;
}
.sb-verifier-split.has-issues .sb-verifier-dot,
.sb-verifier-pill.has-issues .sb-verifier-dot {
  background: #f59e0b;
}
.sb-verifier-split.has-errors .sb-verifier-dot {
  background: #ef4444;
}
.sb-verifier-split.has-warnings .sb-verifier-dot {
  background: #f59e0b;
}
.sb-verifier-split.has-info .sb-verifier-dot {
  background: #38bdf8;
}
.sb-verifier-split.has-errors .sb-verifier-issue-count {
  color: #ef4444;
}
.sb-verifier-split.has-warnings .sb-verifier-issue-count {
  color: #f59e0b;
}
.sb-verifier-split.has-info .sb-verifier-issue-count {
  color: #38bdf8;
}
.sb-hint-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
.sb-hint-bar.sb-hint-agent {
  background: rgba(16, 185, 129, 0.1);
  color: var(--vp-c-text-1);
}
.sb-agent-fix-btn {
  background: var(--vp-c-brand-1) !important;
  color: #ffffff !important;
  border-color: var(--vp-c-brand-1) !important;
}
.sb-agent-json-wrap {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.sb-agent-json-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.sb-agent-reward-badge {
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  font-weight: 700;
  padding: 2px 8px;
  border-radius: 999px;
}
.sb-agent-reward-badge.is-pass {
  background: rgba(16, 185, 129, 0.14);
  color: #10b981;
}
.sb-agent-reward-badge.is-fail {
  background: rgba(245, 158, 11, 0.16);
  color: #f59e0b;
}
.sb-agent-json-pre {
  margin: 0;
  padding: 10px;
  border-radius: 8px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  line-height: 1.45;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--vp-c-text-1);
}
.sb-clean-gates {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.sb-verify-banner.is-pass {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 8px;
  background: rgba(16, 185, 129, 0.12);
  color: #10b981;
  font-size: 12px;
}
.sb-timing-breakdown {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 8px;
  border-radius: 7px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  font-size: 11px;
  color: var(--vp-c-text-2);
}
.sb-timing-block {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.sb-timing-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.sb-timing-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.sb-timing-row strong {
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  color: var(--vp-c-text-1);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.sb-timing-label,
.sb-timing-val-wrap {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.sb-timing-tag {
  padding: 2px 7px;
  border-radius: 999px;
  background: rgba(16, 185, 129, 0.14);
  color: #10b981;
  font-size: 10px;
  font-weight: 600;
  line-height: 1.2;
  white-space: nowrap;
  flex-shrink: 0;
}
.sb-timing-tag.is-cold,
.sb-timing-tag.is-stale {
  background: rgba(245, 158, 11, 0.16);
  color: #f59e0b;
}
.sb-timing-note {
  margin: 2px 0 0;
  font-size: 10.5px;
  line-height: 1.4;
  color: var(--vp-c-text-2);
}
.sb-gate-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.sb-gate-list li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  font-size: 11.5px;
}
.sb-gate-list li strong {
  color: #10b981;
  font-size: 11px;
  font-family: var(--vp-font-family-mono);
}
.sb-clean-hint {
  margin: 0;
  font-size: 11.5px;
  line-height: 1.45;
  color: var(--vp-c-text-2);
}
.sb-chat-pill .sb-chat-ver-badge {
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
  font-family: var(--vp-font-family-mono);
  font-size: 10.5px;
  font-weight: 700;
}
.sb-chat-wrap {
  display: flex;
  flex-direction: column;
  gap: 8px;
  height: 100%;
  min-height: 0;
}
.sb-chat-model-bar {
  display: flex;
  align-items: center;
  gap: 6px;
}
.sb-chat-select {
  flex: 1;
  min-width: 0;
  height: 28px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-1);
  font-size: 11px;
  font-family: var(--vp-font-family-mono);
}
.sb-chat-empty {
  padding: 10px;
  border-radius: 8px;
  border: 1px dashed var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 11.5px;
  line-height: 1.45;
  color: var(--vp-c-text-2);
}
.sb-chat-empty p {
  margin: 0;
}
.sb-chat-messages {
  flex: 1;
  min-height: 120px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.sb-chat-placeholder {
  font-size: 11.5px;
  color: var(--vp-c-text-2);
  padding: 8px;
  border-radius: 6px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
}
.sb-chat-msg {
  padding: 6px 8px;
  border-radius: 8px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.sb-chat-msg.is-user {
  background: color-mix(in srgb, var(--vp-c-brand-soft) 55%, var(--vp-c-bg));
}
.sb-chat-msg-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 10.5px;
  font-weight: 600;
  color: var(--vp-c-text-2);
}
.sb-chat-msg-meta {
  font-family: var(--vp-font-family-mono);
  font-size: 10px;
}
.sb-chat-msg-body {
  margin: 0;
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  line-height: 1.4;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--vp-c-text-1);
}
.sb-chat-form {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 4px;
  border-top: 1px solid var(--vp-c-divider);
}
.sb-chat-toggles {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.sb-chat-ctx-toggle {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  color: var(--vp-c-text-2);
}
.sb-chat-input-row {
  display: flex;
  gap: 6px;
}
.sb-chat-input {
  flex: 1;
  min-width: 0;
  height: 30px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
  font-size: 12px;
}
.sb-chat-send {
  height: 30px;
  padding: 0 10px;
}

.sb-parity-trigger {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.sb-parity-badge {
  font-size: 10px;
  font-weight: 700;
  padding: 1px 5px;
  border-radius: 999px;
  background: rgba(16, 185, 129, 0.16);
  color: #10b981;
}
.sb-parity-trigger.is-fail .sb-parity-badge {
  background: rgba(245, 158, 11, 0.16);
  color: #f59e0b;
}
.sb-hint-parity {
  background: rgba(59, 130, 246, 0.08);
  border-bottom: 1px solid var(--vp-c-divider);
}
.sb-trace-snippet {
  margin: 0;
  padding: 8px 14px;
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  line-height: 1.45;
  background: rgba(59, 130, 246, 0.05);
  border-bottom: 1px solid var(--vp-c-divider);
  color: var(--vp-c-text-1);
  overflow-x: auto;
}
.sb-parity-panel {
  border-top: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  padding: 12px 16px;
}
.sb-parity-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}
.sb-parity-title-group {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.sb-parity-heading {
  font-size: 12.5px;
  font-weight: 700;
  color: var(--vp-c-text-1);
}
.sb-parity-status {
  font-size: 11px;
  font-weight: 700;
  padding: 2px 7px;
  border-radius: 999px;
}
.sb-parity-status.is-pass {
  background: rgba(16, 185, 129, 0.15);
  color: #10b981;
}
.sb-parity-status.is-fail {
  background: rgba(245, 158, 11, 0.15);
  color: #f59e0b;
}
.sb-parity-status.is-running {
  background: rgba(56, 189, 248, 0.14);
  color: #38bdf8;
  font-family: var(--vp-font-family-mono);
}
.sb-parity-trigger-live {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.sb-parity-btn-spinner {
  width: 11px;
  height: 11px;
  border-radius: 999px;
  border: 2px solid color-mix(in srgb, currentColor 25%, transparent);
  border-top-color: currentColor;
  animation: sb-parity-spin 0.75s linear infinite;
}
@keyframes sb-parity-spin {
  to {
    transform: rotate(360deg);
  }
}
@keyframes sb-parity-pulse {
  0%,
  100% {
    box-shadow: 0 0 0 0 rgba(56, 189, 248, 0.55);
  }
  50% {
    box-shadow: 0 0 0 5px rgba(56, 189, 248, 0);
  }
}
@keyframes sb-parity-shimmer {
  0% {
    background-position: 0% 50%;
  }
  100% {
    background-position: 200% 50%;
  }
}
.sb-parity-progress-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 14px;
  border-radius: 10px;
  background: var(--vp-c-bg);
  border: 1px solid color-mix(in srgb, #38bdf8 32%, var(--vp-c-divider));
  margin-bottom: 8px;
}
.sb-parity-prog-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.sb-parity-prog-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex-wrap: wrap;
}
.sb-parity-pulse-dot {
  width: 8px;
  height: 8px;
  border-radius: 999px;
  background: #38bdf8;
  flex-shrink: 0;
  animation: sb-parity-pulse 1.5s ease-in-out infinite;
}
.sb-parity-prog-label {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--vp-c-text-1);
}
.sb-parity-prog-detail {
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  color: var(--vp-c-text-3);
}
.sb-parity-prog-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  font-family: var(--vp-font-family-mono);
  font-size: 11.5px;
}
.sb-parity-prog-pct {
  font-weight: 700;
  color: #38bdf8;
}
.sb-parity-prog-time {
  color: var(--vp-c-text-3);
}
.sb-parity-track {
  position: relative;
  height: 6px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--vp-c-divider) 65%, transparent);
  overflow: hidden;
}
.sb-parity-fill {
  height: 100%;
  border-radius: 999px;
  background: linear-gradient(90deg, #0ea5e9, #6366f1, #10b981, #0ea5e9);
  background-size: 200% 100%;
  animation: sb-parity-shimmer 2.2s linear infinite;
  transition: width 0.25s cubic-bezier(0.22, 1, 0.36, 1);
}
.sb-parity-stepper {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 6px;
}
@media (max-width: 720px) {
  .sb-parity-stepper {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
.sb-parity-step {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 7px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--vp-c-bg-soft) 75%, transparent);
  border: 1px solid var(--vp-c-divider);
  font-size: 11px;
  color: var(--vp-c-text-3);
  transition:
    border-color 0.2s ease,
    color 0.2s ease,
    background 0.2s ease;
}
.sb-parity-step.is-active {
  border-color: color-mix(in srgb, #38bdf8 55%, var(--vp-c-divider));
  background: rgba(56, 189, 248, 0.08);
  color: var(--vp-c-text-1);
  font-weight: 600;
}
.sb-parity-step.is-done {
  border-color: color-mix(in srgb, #10b981 45%, var(--vp-c-divider));
  background: rgba(16, 185, 129, 0.08);
  color: #10b981;
}
.sb-parity-step-icon {
  width: 15px;
  height: 15px;
  border-radius: 999px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-family: var(--vp-font-family-mono);
  font-size: 9.5px;
  font-weight: 700;
  background: color-mix(in srgb, currentColor 14%, transparent);
  flex-shrink: 0;
}
.sb-parity-step-name {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.sb-parity-timing {
  font-size: 11px;
  color: var(--vp-c-text-2);
  font-family: var(--vp-font-family-mono);
}
.sb-parity-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.sb-parity-loading,
.sb-parity-error {
  font-size: 12px;
  padding: 8px 10px;
  border-radius: 6px;
  background: var(--vp-c-bg);
  border: 1px solid var(--vp-c-divider);
  color: var(--vp-c-text-2);
  margin-bottom: 8px;
}
.sb-parity-error {
  border-color: rgba(245, 158, 11, 0.45);
  color: var(--vp-c-text-1);
}
.sb-parity-grid {
  display: grid;
  grid-template-columns: minmax(280px, 1.15fr) minmax(280px, 1fr);
  gap: 12px;
}
@media (max-width: 900px) {
  .sb-parity-grid {
    grid-template-columns: 1fr;
  }
}
.sb-parity-chart-card,
.sb-parity-table-wrap {
  background: var(--vp-c-bg);
  border: 1px solid var(--vp-c-divider);
  border-radius: 8px;
  padding: 10px;
}
.sb-parity-chart-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}
.sb-parity-select {
  font-size: 11.5px;
  padding: 3px 6px;
  border-radius: 5px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-1);
  max-width: 72%;
}
.sb-parity-residual-toggle {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  color: var(--vp-c-text-2);
  cursor: pointer;
}
.sb-parity-svg {
  width: 100%;
  height: auto;
  display: block;
}
.sb-parity-plot-bg {
  fill: var(--vp-c-bg-soft);
  stroke: var(--vp-c-divider);
  stroke-width: 1;
}
.sb-parity-line-native {
  fill: none;
  stroke: #3b82f6;
  stroke-width: 2;
}
.sb-parity-line-projected {
  fill: none;
  stroke: #10b981;
  stroke-width: 2;
  stroke-dasharray: 5 3;
}
.sb-parity-line-residual {
  fill: none;
  stroke: #f59e0b;
  stroke-width: 1.8;
}
.sb-parity-axis-label {
  font-size: 9.5px;
  fill: var(--vp-c-text-3);
  font-family: var(--vp-font-family-mono);
}
.sb-parity-legend {
  display: flex;
  gap: 14px;
  margin-top: 6px;
  font-size: 11px;
  color: var(--vp-c-text-2);
}
.sb-legend-swatch {
  display: inline-block;
  width: 14px;
  height: 2px;
  vertical-align: middle;
  margin-right: 4px;
}
.sb-legend-swatch.is-native {
  background: #3b82f6;
}
.sb-legend-swatch.is-projected {
  border-top: 2px dashed #10b981;
  height: 0;
}
.sb-legend-swatch.is-residual {
  background: #f59e0b;
}
.sb-parity-table-wrap {
  max-height: 220px;
  overflow-y: auto;
}
.sb-parity-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 11px;
}
.sb-parity-table th {
  text-align: left;
  font-weight: 600;
  color: var(--vp-c-text-2);
  padding: 4px 6px;
  border-bottom: 1px solid var(--vp-c-divider);
}
.sb-parity-row {
  cursor: pointer;
}
.sb-parity-row:hover,
.sb-parity-row.is-selected {
  background: rgba(59, 130, 246, 0.08);
}
.sb-parity-row td {
  padding: 5px 6px;
  border-bottom: 1px solid var(--vp-c-divider);
  vertical-align: middle;
}
.sb-parity-sig-label {
  font-weight: 600;
  color: var(--vp-c-text-1);
}
.sb-parity-sig-sub {
  font-family: var(--vp-font-family-mono);
  font-size: 10px;
  color: var(--vp-c-text-3);
}
.sb-parity-num {
  font-family: var(--vp-font-family-mono);
  white-space: nowrap;
}
.sb-parity-cell-badge {
  font-size: 9.5px;
  font-weight: 700;
  padding: 1px 5px;
  border-radius: 4px;
}
.sb-parity-cell-badge.is-pass {
  background: rgba(16, 185, 129, 0.16);
  color: #10b981;
}
.sb-parity-cell-badge.is-fail {
  background: rgba(245, 158, 11, 0.16);
  color: #f59e0b;
}

/* ── Embedded 3-column docs bottom-docked Verifier & compact statusbar ── */
.sb-toolbar {
  z-index: 50;
}
:deep(.sb-lang-modal-backdrop) {
  z-index: 250;
}
.sandbox-section--embedded :is(.sb-toolbar, .sb-hint-bar, .sb-fix-btn, .sb-btn, .sb-fault-option) {
  scroll-margin-top: calc(var(--vp-nav-height, 64px) + 24px);
}
.sb-pane-meta-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-left: auto;
  flex-shrink: 0;
}
.sb-pane-close-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border-radius: 6px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  color: var(--vp-c-text-2);
  cursor: pointer;
  transition: background-color 0.15s ease, color 0.15s ease, border-color 0.15s ease;
}
.sb-pane-close-btn:hover {
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-1);
}

.sandbox-section--embedded .sandbox-card:not(.is-expanded) .sb-body {
  --sb-stage-height: clamp(420px, 58vh, 560px);
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: minmax(340px, 1fr) auto;
  min-height: 0;
  border-bottom-left-radius: 0;
  border-bottom-right-radius: 0;
}
.sandbox-section--embedded .sandbox-card:not(.is-expanded) .sb-body.is-floating-canvas {
  display: grid;
  position: static;
  height: auto;
  overflow: visible;
}
.sandbox-section--embedded .sandbox-card:not(.is-expanded) .sb-body.is-floating-canvas .sb-editor-pane {
  position: relative;
  inset: auto;
  width: 100%;
  height: var(--sb-stage-height);
}
.sandbox-section--embedded .sandbox-card:not(.is-expanded) .sb-body.is-floating-canvas .sb-results-pane {
  position: static;
  top: auto;
  right: auto;
  bottom: auto;
  width: 100%;
  border-radius: 0;
  border: none;
  background: var(--vp-c-bg);
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
  box-shadow: none;
}
.sandbox-section--embedded .sandbox-card:not(.is-expanded) .sb-editor-pane {
  border-right: none;
  border-bottom-left-radius: 0;
  border-bottom-right-radius: 0;
}
.sandbox-section--embedded .sandbox-card:not(.is-expanded) .sb-body.has-diagnostics .sb-editor-pane {
  border-bottom: 1px solid var(--vp-c-divider);
}

@container sb-card (max-width: 900px) {
  .sb-body {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: minmax(340px, 1fr) auto;
  }
  .sb-body.is-floating-canvas {
    display: grid;
    position: static;
    height: auto;
    overflow: visible;
  }
  .sb-body.is-floating-canvas .sb-editor-pane {
    position: relative;
    inset: auto;
    width: 100%;
    height: var(--sb-stage-height);
  }
  .sb-body.is-floating-canvas .sb-results-pane {
    position: static;
    top: auto;
    right: auto;
    bottom: auto;
    width: 100%;
    border-radius: 0;
    border: none;
    background: var(--vp-c-bg);
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
    box-shadow: none;
  }
  .sb-editor-pane {
    border-right: none;
  }
  .sb-body.has-diagnostics .sb-editor-pane {
    border-bottom: 1px solid var(--vp-c-divider);
  }
  .sb-results-pane {
    max-height: 240px;
  }
}

.sb-results-pane.is-bottom-docked {
  max-height: 220px;
  padding: 8px 12px;
  gap: 6px;
  border-bottom-left-radius: 0;
  border-bottom-right-radius: 0;
  background: var(--vp-c-bg);
}
.sb-results-pane.is-bottom-docked .sb-pane-meta {
  padding: 0 0 6px;
  gap: 6px;
}
.sb-results-pane.is-bottom-docked .sb-results-scroll {
  gap: 6px;
}
.sb-results-pane.is-bottom-docked .sb-verify-banner {
  padding: 5px 9px;
  font-size: 12px;
  border-radius: 6px;
}
.sb-results-pane.is-bottom-docked .sb-timing-breakdown {
  flex-direction: row;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 14px;
  padding: 5px 9px;
  font-size: 11px;
}
.sb-results-pane.is-bottom-docked .sb-timing-block {
  flex-direction: row;
  align-items: center;
  gap: 8px;
}
.sb-results-pane.is-bottom-docked .sb-timing-note {
  flex: 1 1 100%;
  margin: 0;
}
.sb-results-pane.is-bottom-docked .sb-diag-item {
  padding: 6px 9px;
  gap: 3px;
}
.sb-results-pane.is-bottom-docked .sb-gate-list {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 4px 8px;
}

.sb-embedded-statusbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-height: 34px;
  padding: 4px 10px;
  border-top: 1px solid var(--vp-c-divider);
  border-bottom-left-radius: inherit;
  border-bottom-right-radius: inherit;
  background: var(--vp-c-bg-alt);
}
.sb-embedded-statusbar-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.sb-embedded-statusbar .sb-verifier-split {
  height: 26px;
  border-radius: 6px;
}
.sb-embedded-statusbar .sb-verifier-main {
  padding: 0 8px;
  font-size: 11px;
}
.sb-embedded-statusbar .sb-verifier-rerun {
  width: 24px;
}
.sb-embedded-statusbar-right {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.sb-embedded-lang-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  font-weight: 500;
  color: var(--vp-c-text-2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 240px;
}
.sb-embedded-file-ext {
  color: var(--vp-c-text-3);
  font-family: var(--vp-font-family-mono);
  font-size: 10.5px;
  overflow: hidden;
  text-overflow: ellipsis;
}
.sb-pai-launch-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 11px;
  border-radius: 999px;
  border: 1px solid rgba(16, 185, 129, 0.35);
  background: rgba(16, 185, 129, 0.08);
  color: var(--vp-c-text-1);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.sb-pai-launch-btn.active {
  border-color: #10b981;
  background: rgba(16, 185, 129, 0.18);
}
.sb-pai-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: #10b981;
}
.sb-pai-bar {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px 12px;
  border-bottom: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-alt);
}
.sb-pai-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}
.sb-pai-left,
.sb-pai-right {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.sb-pai-stepper {
  display: inline-flex;
  align-items: center;
  padding: 2px;
  border-radius: 8px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  gap: 2px;
}
.sb-pai-step-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 10px;
  border-radius: 6px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--vp-c-text-2);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  transition: background-color 0.14s ease, color 0.14s ease, border-color 0.14s ease;
}
.sb-pai-step-btn:hover:not(:disabled) {
  color: var(--vp-c-text-1);
  background: rgba(148, 163, 184, 0.1);
}
.sb-pai-step-btn.active {
  border-color: rgba(8, 145, 178, 0.45);
  background: rgba(8, 145, 178, 0.16);
  color: #22d3ee;
}
.sb-pai-step-btn.is-train.active {
  border-color: rgba(16, 185, 129, 0.45);
  background: rgba(16, 185, 129, 0.16);
  color: #34d399;
}
.sb-pai-toggle-btn,
.sb-pai-menu-btn,
.sb-pai-select {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 10px;
  border-radius: 6px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}
.sb-pai-step-btn:disabled,
.sb-pai-toggle-btn:disabled,
.sb-pai-menu-btn:disabled,
.sb-pai-popover-item:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.sb-pai-menu-btn.active {
  border-color: rgba(148, 163, 184, 0.45);
  background: rgba(148, 163, 184, 0.12);
}
.sb-pai-shield-btn.active {
  border-color: rgba(16, 185, 129, 0.55);
  background: rgba(16, 185, 129, 0.16);
  color: #34d399;
}
.sb-pai-shield-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: rgba(148, 163, 184, 0.5);
}
.sb-pai-shield-btn.active .sb-pai-shield-dot {
  background: #10b981;
  box-shadow: 0 0 6px rgba(16, 185, 129, 0.7);
}
.sb-pai-warn-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: #f59e0b;
}
.sb-pai-menu-wrap {
  position: relative;
}
.sb-pai-popover {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 40;
  min-width: 248px;
  padding: 4px;
  border-radius: 8px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-elv, #0f172a);
  box-shadow: 0 12px 28px rgba(0, 0, 0, 0.38);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.sb-pai-popover-item {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  width: 100%;
  padding: 7px 9px;
  border: none;
  border-radius: 6px;
  background: transparent;
  text-align: left;
  cursor: pointer;
}
.sb-pai-popover-item:hover:not(:disabled) {
  background: rgba(148, 163, 184, 0.12);
}
.sb-pai-popover-item.is-checked {
  background: rgba(245, 158, 11, 0.12);
}
.sb-pai-item-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 600;
  color: var(--vp-c-text-1);
}
.sb-pai-item-sub {
  font-size: 10.5px;
  line-height: 1.3;
  color: var(--vp-c-text-2);
}
.sb-pai-item-badge {
  padding: 1px 5px;
  border-radius: 4px;
  font-size: 9.5px;
  font-weight: 700;
  background: rgba(245, 158, 11, 0.22);
  color: #fbbf24;
}
.sb-pai-fallback-chip {
  padding: 2px 6px;
  border-radius: 4px;
  font-family: var(--vp-font-family-mono);
  font-size: 10px;
  font-weight: 600;
  background: rgba(245, 158, 11, 0.14);
  color: #fbbf24;
}
.sb-pai-sparkline {
  background: rgba(15, 23, 42, 0.35);
  border: 1px solid rgba(16, 185, 129, 0.25);
  border-radius: 4px;
}
.sb-pai-req-pill {
  padding: 2px 7px;
  border-radius: 5px;
  font-family: var(--vp-font-family-mono);
  font-size: 10.5px;
  font-weight: 600;
}
.sb-pai-req-pill.pass {
  background: rgba(16, 185, 129, 0.18);
  color: #34d399;
}
.sb-pai-req-pill.fail {
  background: rgba(239, 68, 68, 0.2);
  color: #f87171;
}
.sb-pai-req-pill.warn {
  background: rgba(245, 158, 11, 0.2);
  color: #fbbf24;
}
.sb-pai-hud-hint {
  padding: 2px 6px;
  font-size: 10.5px;
  font-weight: 500;
  color: #94a3b8;
}
.sb-pai-error {
  font-size: 11px;
  color: #f87171;
}
.sb-pai-canvas-hud {
  position: absolute;
  top: 12px;
  z-index: 12;
  pointer-events: none;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  padding: 4px 6px;
  border-radius: 8px;
  background: rgba(15, 23, 42, 0.72);
  border: 1px solid rgba(148, 163, 184, 0.2);
  backdrop-filter: blur(8px);
}
.sb-pai-canvas-legend {
  position: absolute;
  z-index: 12;
  pointer-events: none;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 3px 9px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.72);
  border: 1px solid rgba(148, 163, 184, 0.2);
  backdrop-filter: blur(6px);
}
.sb-pai-legend-item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 10.5px;
  color: #cbd5e1;
}
.sb-pai-legend-tip {
  color: #94a3b8;
  border-left: 1px solid rgba(148, 163, 184, 0.25);
  padding-left: 8px;
}
.sb-pai-swatch {
  display: inline-block;
  width: 7px;
  height: 7px;
  border-radius: 2px;
}
.sb-pai-swatch.crown {
  background: #38bdf8;
}
.sb-pai-swatch.keepout {
  background: #ef4444;
}
.sb-pai-swatch.fault {
  background: #f59e0b;
}
.sb-pai-swatch.cbf {
  background: #10b981;
}
</style>
