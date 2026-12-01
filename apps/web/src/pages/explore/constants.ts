// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  CpuIcon,
  FileCodeIcon,
  FlameIcon,
  GearIcon,
  PackageIcon,
  PulseIcon,
  SlidersIcon,
  StackIcon,
  WorkflowIcon,
} from "@primer/octicons-react";
import React from "react";

export interface PostData {
  id: string;
  [key: string]: unknown;
}

export interface TopicData {
  id?: string | undefined;
  name: string;
  tag?: string | undefined;
  concept?: string | undefined;
  display_name?: string | undefined;
  postsCount?: number | undefined;
  [key: string]: unknown;
}

export interface PackageData {
  name: string;
  version?: string | undefined;
  description?: string | undefined;
  [key: string]: unknown;
}

export interface RepoData {
  id?: string | undefined;
  provider?: string | undefined;
  namespace: string;
  project: string;
  description?: string | undefined;
  avatar_url?: string | undefined;
  [key: string]: unknown;
}

export interface PersonData {
  id?: string | undefined;
  username?: string | undefined;
  name?: string | undefined;
  avatar?: string | undefined;
  [key: string]: unknown;
}

export const CURATED_ENGINEERING_DOMAINS = [
  { tag: "Aerodynamics", name: "Aerodynamics", icon: PulseIcon, desc: "NACA airfoils, compressible flow & CFD" },
  {
    tag: "Thermodynamics",
    name: "Thermodynamics",
    icon: FlameIcon,
    desc: "Heat transfer, cooling cycles & thermal grids",
  },
  { tag: "Robotics", name: "Robotics", icon: CpuIcon, desc: "Kinematics, inverse dynamics & bipedal control" },
  { tag: "AdditiveMfg", name: "AdditiveMfg", icon: GearIcon, desc: "Toolpaths, slicing & 5-axis CNC G-Code" },
  { tag: "DigitalTwin", name: "DigitalTwin", icon: StackIcon, desc: "AAS Asset Administration Shells & telemetry" },
  {
    tag: "ControlSystems",
    name: "ControlSystems",
    icon: SlidersIcon,
    desc: "State-space, PID & closed-loop stability",
  },
  {
    tag: "Multibody",
    name: "Multibody",
    icon: WorkflowIcon,
    desc: "Rigid body mechanics, joints & articulated assemblies",
  },
  { tag: "CAD", name: "CAD 3D", icon: PackageIcon, desc: "STEP, OpenCASCADE & procedural CSG geometry" },
];

export type ExploreLandingTab = "explore" | "trending" | "packages" | "repositories";

export const SEARCH_TABS = ["Top", "Latest", "People", "Media", "Packages", "Repositories"] as const;

export type SearchTab = (typeof SEARCH_TABS)[number];

export const TOPIC_TABS = ["Top", "Latest"] as const;

export const TOPIC_ARTIFACT_TABS: {
  id: string;
  label: string;
  icon?: React.ComponentType<{ size?: number | undefined; style?: React.CSSProperties | undefined }> | undefined;
}[] = [
  { id: "all", label: "All Posts" },
  { id: "cad", label: "CAD 3D", icon: PackageIcon },
  { id: "simulation", label: "FEA / CFD", icon: FlameIcon },
  { id: "plot", label: "Plots & Data", icon: PulseIcon },
  { id: "modelica", label: "Modelica Code", icon: FileCodeIcon },
];
