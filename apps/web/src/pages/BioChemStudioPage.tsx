// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  AlertIcon,
  BeakerIcon,
  CheckCircleFillIcon,
  DownloadIcon,
  PlayIcon,
  PulseIcon,
  WorkflowIcon,
} from "@primer/octicons-react";
import { Button } from "@primer/react";
import DOMPurify from "dompurify";
import React, { useCallback, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import styled from "styled-components";
import {
  checkBiochemBalance,
  estimateBiochemProperties,
  renderDexpiDiagram,
  renderFluxDiagram,
  renderSbolDiagram,
  runBiochemDfba,
  solveBiochemFlash,
  validateOmex,
  validatePetab,
  type BiochemBalanceResponse,
  type BiochemDfbaRequest,
  type BiochemDfbaResponse,
  type BiochemFlashMode,
  type BiochemFlashModel,
  type BiochemFlashRequest,
  type BiochemFlashResponse,
  type BiochemPropertiesResponse,
  type DexpiDiagramResponse,
  type FluxDiagramRequest,
  type FluxDiagramResponse,
  type OmexValidateResponse,
  type PetabValidateResponse,
  type SbolDiagramRequest,
  type SbolDiagramResponse,
} from "../api/biochem.js";
import PageHeader from "../components/PageHeader.js";
import { useTheme } from "../theme.js";
import { getApiErrorMessage } from "../util/error.js";
import { usePageTitle } from "../util/title.js";

type BioChemTabId = "balance" | "flash" | "properties" | "dfba" | "dexpi" | "diagrams" | "validation";

interface TabDef {
  id: BioChemTabId;
  label: string;
  badge: string;
}

const BIOCHEM_TABS: readonly TabDef[] = [
  { id: "balance", label: "Reaction Balance", badge: "Stoichiometry" },
  { id: "flash", label: "PT/PH/PS/VLLE Flash", badge: "Thermo" },
  { id: "properties", label: "SMILES Joback Properties", badge: "Group Contrib" },
  { id: "dfba", label: "Fed-Batch dFBA", badge: "Bioreactor" },
  { id: "dexpi", label: "DEXPI P&ID SVG", badge: "ISA-5.1" },
  { id: "diagrams", label: "SBOL / Metabolic Flux", badge: "Bio Diagrams" },
  { id: "validation", label: "OMEX & PEtab", badge: "Standards" },
];

// ─────────────────────────────────────────────────────────────────────────────
// Styled Workbench Components (using --ms-* / --color-* theme tokens)
// ─────────────────────────────────────────────────────────────────────────────

const PageRoot = styled.div`
  min-height: 100vh;
  background: var(--ms-bg);
  color: var(--ms-text-1);
  display: flex;
  flex-direction: column;
`;

const StudioContainer = styled.div`
  width: 100%;
  max-width: 1420px;
  margin: 0 auto;
  padding: 16px 20px 48px;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 16px;
`;

const TabBar = styled.nav`
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding: 8px;
  background: var(--ms-bg-elv);
  border: 1px solid var(--ms-border);
  border-radius: 10px;
`;

const TabButton = styled.button<{ $active: boolean }>`
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 8px 14px;
  border-radius: 8px;
  border: 1px solid ${(p) => (p.$active ? "var(--ms-brand)" : "transparent")};
  background: ${(p) => (p.$active ? "var(--ms-brand-soft)" : "transparent")};
  color: ${(p) => (p.$active ? "var(--ms-text-heading)" : "var(--ms-text-2)")};
  font-family: var(--ms-font-sans);
  font-size: 13px;
  font-weight: ${(p) => (p.$active ? 600 : 500)};
  cursor: pointer;
  transition:
    background-color 0.15s ease,
    color 0.15s ease,
    border-color 0.15s ease;

  &:hover {
    background: ${(p) => (p.$active ? "var(--ms-brand-soft)" : "var(--ms-surface-hover)")};
    color: var(--ms-text-1);
  }
`;

const TabBadge = styled.span`
  font-size: 10px;
  font-family: var(--ms-font-mono);
  padding: 2px 6px;
  border-radius: 999px;
  background: var(--ms-surface-hover);
  border: 1px solid var(--ms-divider);
  color: var(--ms-text-2);
`;

const SplitGrid = styled.div`
  display: grid;
  grid-template-columns: minmax(340px, 1fr) minmax(420px, 1.35fr);
  gap: 16px;
  align-items: start;

  @media (max-width: 1040px) {
    grid-template-columns: 1fr;
  }
`;

const Panel = styled.section`
  background: var(--ms-bg-elv);
  border: 1px solid var(--ms-border);
  border-radius: 12px;
  padding: 16px;
  box-shadow: var(--ms-shadow-card);
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
`;

const PanelHeader = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
`;

const PanelTitle = styled.h3`
  margin: 0;
  font-size: 15px;
  font-weight: 700;
  color: var(--ms-text-heading);
`;

const MutedNote = styled.p`
  margin: 0;
  font-size: 12.5px;
  line-height: 1.45;
  color: var(--ms-text-2);
`;

const PresetRow = styled.div`
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
`;

const ChipButton = styled.button<{ $active?: boolean | undefined }>`
  padding: 5px 10px;
  border-radius: 6px;
  border: 1px solid ${(p) => (p.$active ? "var(--ms-brand)" : "var(--ms-border)")};
  background: ${(p) => (p.$active ? "var(--ms-brand-soft)" : "var(--ms-bg-inset)")};
  color: ${(p) => (p.$active ? "var(--ms-text-heading)" : "var(--ms-text-2)")};
  font-size: 12px;
  font-weight: ${(p) => (p.$active ? 600 : 500)};
  cursor: pointer;

  &:hover {
    background: var(--ms-surface-hover);
    color: var(--ms-text-1);
  }
`;

const FieldGrid = styled.div`
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
  gap: 10px;
`;

const FieldLabel = styled.label`
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  font-weight: 600;
  color: var(--ms-text-2);
`;

const TextInput = styled.input`
  padding: 7px 10px;
  border-radius: 6px;
  border: 1px solid var(--ms-border);
  background: var(--ms-bg-inset);
  color: var(--ms-text-1);
  font-family: var(--ms-font-mono);
  font-size: 12.5px;
  width: 100%;
  box-sizing: border-box;
`;

const SelectInput = styled.select`
  padding: 7px 10px;
  border-radius: 6px;
  border: 1px solid var(--ms-border);
  background: var(--ms-bg-inset);
  color: var(--ms-text-1);
  font-family: var(--ms-font-sans);
  font-size: 12.5px;
  width: 100%;
  box-sizing: border-box;
`;

const CodeTextarea = styled.textarea`
  width: 100%;
  box-sizing: border-box;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--ms-border);
  background: var(--ms-bg-inset);
  color: var(--ms-text-1);
  font-family: var(--ms-font-mono);
  font-size: 12px;
  line-height: 1.45;
  resize: vertical;
`;

const StatusBanner = styled.div<{ $tone: "pass" | "fail" | "info" | "warn" }>`
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 12px;
  border-radius: 8px;
  font-size: 12.5px;
  font-weight: 600;
  background: ${(p) =>
    p.$tone === "pass"
      ? "var(--ms-status-pass-bg)"
      : p.$tone === "fail"
        ? "var(--ms-status-fail-bg)"
        : p.$tone === "warn"
          ? "var(--ms-status-warn-bg)"
          : "var(--ms-status-info-bg)"};
  border: 1px solid
    ${(p) =>
      p.$tone === "pass"
        ? "var(--ms-status-pass-border)"
        : p.$tone === "fail"
          ? "var(--ms-status-fail-border)"
          : p.$tone === "warn"
            ? "var(--ms-status-warn-border)"
            : "var(--ms-status-info-border)"};
  color: ${(p) =>
    p.$tone === "pass"
      ? "var(--ms-status-pass-fg)"
      : p.$tone === "fail"
        ? "var(--ms-status-fail-fg)"
        : p.$tone === "warn"
          ? "var(--ms-status-warn-fg)"
          : "var(--ms-status-info-fg)"};
`;

const KpiGrid = styled.div`
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(135px, 1fr));
  gap: 10px;
`;

const KpiCard = styled.div`
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--ms-divider);
  background: var(--ms-bg-inset);
`;

const KpiLabel = styled.div`
  font-size: 11px;
  color: var(--ms-text-2);
  margin-bottom: 3px;
`;

const KpiValue = styled.div`
  font-size: 15px;
  font-weight: 700;
  font-family: var(--ms-font-mono);
  color: var(--ms-text-heading);
`;

const DataTable = styled.table`
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;

  th,
  td {
    text-align: left;
    padding: 7px 8px;
    border-bottom: 1px solid var(--ms-divider);
  }

  th {
    font-weight: 600;
    color: var(--ms-text-2);
    background: var(--ms-surface-hover);
  }

  td {
    font-family: var(--ms-font-mono);
    color: var(--ms-text-1);
  }
`;

const JsonPre = styled.pre`
  margin: 0;
  padding: 12px;
  border-radius: 8px;
  border: 1px solid var(--ms-divider);
  background: var(--color-pre-bg);
  color: var(--ms-text-1);
  font-family: var(--ms-font-mono);
  font-size: 11.5px;
  line-height: 1.45;
  overflow: auto;
  max-height: 300px;
`;

const SvgFrame = styled.div`
  width: 100%;
  overflow: auto;
  padding: 12px;
  box-sizing: border-box;
  border-radius: 10px;
  border: 1px solid var(--ms-border);
  background: var(--ms-bg-inset);
  display: flex;
  justify-content: center;
  align-items: center;

  svg {
    max-width: 100%;
    height: auto;
  }
`;

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function sanitizeSvg(svg: string): string {
  if (!svg || typeof DOMPurify.sanitize !== "function") return "";
  return DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true } });
}

function downloadSvgFile(filename: string, svg: string): void {
  if (!svg || typeof document === "undefined") return;
  const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function formatNum(value: number | undefined, digits = 4): string {
  if (value === undefined || !Number.isFinite(value)) return "—";
  if (Math.abs(value) >= 1e5 || (Math.abs(value) > 0 && Math.abs(value) < 1e-3)) {
    return value.toExponential(3);
  }
  return value.toFixed(digits);
}

function parseJsonInput<T>(raw: string, label: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    throw new Error(`Invalid JSON in ${label}: ${err instanceof Error ? err.message : "parse error"}`, {
      cause: err,
    });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Pre-populated Engineering Presets
// ─────────────────────────────────────────────────────────────────────────────

const BALANCE_PRESETS = {
  glycolysis: {
    label: "Glycolysis Overall (Balanced)",
    tolerance: "1e-9",
    reactions: [
      {
        name: "GlycolysisOverall",
        reactants: { glc: 1, O2: 6 },
        products: { CO2: 6, H2O: 6 },
      },
    ],
    formulas: {
      glc: "C6H12O6",
      O2: "O2",
      CO2: "CO2",
      H2O: "H2O",
    },
  },
  ethanolFermentation: {
    label: "Ethanol Fermentation + Respiration",
    tolerance: "1e-9",
    reactions: [
      {
        name: "AnaerobicFermentation",
        reactants: { glc: 1 },
        products: { EtOH: 2, CO2: 2 },
      },
      {
        name: "EthanolOxidation",
        reactants: { EtOH: 1, O2: 3 },
        products: { CO2: 2, H2O: 3 },
      },
    ],
    formulas: {
      glc: "C6H12O6",
      EtOH: "C2H6O",
      CO2: "CO2",
      O2: "O2",
      H2O: "H2O",
    },
  },
  imbalanced: {
    label: "Imbalanced H2/O2 Demo",
    tolerance: "1e-9",
    reactions: [
      {
        name: "UnbalancedWaterSynthesis",
        reactants: { H2: 1, O2: 1 },
        products: { H2O: 1 },
      },
    ],
    formulas: {
      H2: "H2",
      O2: "O2",
      H2O: "H2O",
    },
  },
};

const FLASH_PRESETS: Record<
  BiochemFlashMode,
  {
    label: string;
    model: BiochemFlashModel;
    T: string;
    P: string;
    H_target: string;
    S_target: string;
    feedZ: string;
    components: BiochemFlashRequest["components"];
    extraOptions?: Record<string, unknown>;
  }
> = {
  PT: {
    label: "nC5 / nC6 Isothermal Flash (PR)",
    model: "PR",
    T: "350",
    P: "220000",
    H_target: "-12000",
    S_target: "0",
    feedZ: "[0.5, 0.5]",
    components: [
      { name: "nC5", Tc: 469.7, Pc: 3.37e6, omega: 0.251, cpCoeffs: [26.6, 0.34, -1.2e-4, 0] },
      { name: "nC6", Tc: 507.6, Pc: 3.025e6, omega: 0.301, cpCoeffs: [31.2, 0.41, -1.5e-4, 0] },
    ],
  },
  PH: {
    label: "nC5 / nC6 Isenthalpic PH Flash",
    model: "PR",
    T: "350",
    P: "220000",
    H_target: "-12000",
    S_target: "0",
    feedZ: "[0.5, 0.5]",
    components: [
      { name: "nC5", Tc: 469.7, Pc: 3.37e6, omega: 0.251, cpCoeffs: [26.6, 0.34, -1.2e-4, 0] },
      { name: "nC6", Tc: 507.6, Pc: 3.025e6, omega: 0.301, cpCoeffs: [31.2, 0.41, -1.5e-4, 0] },
    ],
    extraOptions: { TMin: 200, TMax: 600 },
  },
  PS: {
    label: "nC5 / nC6 Isentropic PS Flash",
    model: "PR",
    T: "350",
    P: "220000",
    H_target: "-12000",
    S_target: "0",
    feedZ: "[0.5, 0.5]",
    components: [
      { name: "nC5", Tc: 469.7, Pc: 3.37e6, omega: 0.251, cpCoeffs: [26.6, 0.34, -1.2e-4, 0] },
      { name: "nC6", Tc: 507.6, Pc: 3.025e6, omega: 0.301, cpCoeffs: [31.2, 0.41, -1.5e-4, 0] },
    ],
    extraOptions: { TMin: 200, TMax: 600 },
  },
  VLLE: {
    label: "Organic / Water 3-Phase VLLE (NRTL)",
    model: "NRTL",
    T: "340",
    P: "500000",
    H_target: "0",
    S_target: "0",
    feedZ: "[0.5, 0.5]",
    components: [
      { name: "Organic", Psat: 1.4e5 },
      { name: "Water", Psat: 0.8e5 },
    ],
    extraOptions: {
      tau: [
        [0, 2.6],
        [2.6, 0],
      ],
      alpha: [
        [0, 0.2],
        [0.2, 0],
      ],
    },
  },
};

const JOBACK_PRESETS = [
  {
    label: "Ethanol (CCO)",
    mode: "smiles" as const,
    smiles: "CCO",
    groups: { "-CH3": 1, "-CH2-": 1, "-OH(alcohol)": 1 },
  },
  {
    label: "Ethyl Acetate (CC(=O)OCC)",
    mode: "smiles" as const,
    smiles: "CC(=O)OCC",
    groups: { "-CH3": 2, "-CH2-": 1, "-COO-": 1 },
  },
  {
    label: "Acetone (CC(=O)C)",
    mode: "smiles" as const,
    smiles: "CC(=O)C",
    groups: { "-CH3": 2, ">C=O(non-ring)": 1 },
  },
  {
    label: "Phenol (Oc1ccccc1)",
    mode: "smiles" as const,
    smiles: "Oc1ccccc1",
    groups: { "=CH-(ring)": 5, "=C<(ring)": 1, "-OH(phenol)": 1 },
  },
  { label: "Benzene Groups", mode: "groups" as const, smiles: "c1ccccc1", groups: { "=CH-(ring)": 6 } },
];

const DFBA_DEFAULT_PAYLOAD: BiochemDfbaRequest = {
  stoichiometry: [
    [-1, -2, -1],
    [0, 1, -1],
  ],
  lowerBounds: [-10, 0, 0],
  upperBounds: [0, 5, 10],
  objective: [0, 1, 0],
  biomassFluxIndex: 1,
  initialBiomass: 0.5,
  initialVolume: 1.0,
  feedRate: 0.05,
  metabolites: [
    {
      name: "glucose",
      exchangeFluxIndex: 0,
      initialConcentration: 10.0,
      feedConcentration: 20.0,
      vmax: 3.0,
      km: 0.5,
      isSubstrate: true,
    },
    {
      name: "ethanol",
      exchangeFluxIndex: 2,
      initialConcentration: 0.0,
      isSubstrate: false,
    },
  ],
  tEnd: 4.0,
  dt: 0.2,
};

const DEXPI_PRESETS = {
  bioreactor: {
    label: "Bioreactor Train (V-101 → R-201)",
    title: "Fed-Batch Bioreactor P&ID",
    xml: [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<PlantModel xmlns="http://www.dexpi.org/schema/Proteus">',
      '  <PlantInformation SchemaVersion="4.0.1" OriginatingSystem="ModelScriptBioChem"/>',
      '  <Equipment ID="V101" TagName="V-101" ComponentClass="Vessel"/>',
      '  <Equipment ID="P102" TagName="P-102" ComponentClass="Pump"/>',
      '  <Equipment ID="R201" TagName="R-201" ComponentClass="Bioreactor"/>',
      '  <Equipment ID="HX301" TagName="E-301" ComponentClass="HeatExchanger"/>',
      '  <PipingNetworkSystem ID="SYS1">',
      '    <PipingNetworkSegment ID="SEG1" TagName="L-101" ComponentClass="PipingNetworkSegment">',
      '      <Connection FromID="V101" ToID="P102"/>',
      "    </PipingNetworkSegment>",
      '    <PipingNetworkSegment ID="SEG2" TagName="L-102" ComponentClass="PipingNetworkSegment">',
      '      <Connection FromID="P102" ToID="R201"/>',
      "    </PipingNetworkSegment>",
      '    <PipingNetworkSegment ID="SEG3" TagName="L-201" ComponentClass="PipingNetworkSegment">',
      '      <Connection FromID="R201" ToID="HX301"/>',
      "    </PipingNetworkSegment>",
      "  </PipingNetworkSystem>",
      '  <ProcessInstrumentationFunction ID="TIC201" TagName="TIC-201" ComponentClass="ProcessInstrumentationFunction" ProcessVariable="Temperature">',
      '    <Association ItemID="R201"/>',
      "  </ProcessInstrumentationFunction>",
      "</PlantModel>",
    ].join("\n"),
  },
  distillation: {
    label: "Solvent Recovery Column (C-101)",
    title: "Ethanol-Water Distillation P&ID",
    xml: [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<PlantModel xmlns="http://www.dexpi.org/schema/Proteus">',
      '  <PlantInformation SchemaVersion="4.0.1" OriginatingSystem="ModelScriptProcess"/>',
      '  <Equipment ID="F100" TagName="F-100" ComponentClass="Vessel"/>',
      '  <Equipment ID="C101" TagName="C-101" ComponentClass="DistillationColumn"/>',
      '  <Equipment ID="E102" TagName="E-102" ComponentClass="HeatExchanger"/>',
      '  <Equipment ID="V103" TagName="V-103" ComponentClass="Vessel"/>',
      '  <PipingNetworkSystem ID="SYS2">',
      '    <PipingNetworkSegment ID="S1" TagName="FEED-01" ComponentClass="PipingNetworkSegment">',
      '      <Connection FromID="F100" ToID="C101"/>',
      "    </PipingNetworkSegment>",
      '    <PipingNetworkSegment ID="S2" TagName="OVHD-02" ComponentClass="PipingNetworkSegment">',
      '      <Connection FromID="C101" ToID="E102"/>',
      "    </PipingNetworkSegment>",
      '    <PipingNetworkSegment ID="S3" TagName="DIST-03" ComponentClass="PipingNetworkSegment">',
      '      <Connection FromID="E102" ToID="V103"/>',
      "    </PipingNetworkSegment>",
      "  </PipingNetworkSystem>",
      '  <ProcessInstrumentationFunction ID="PIC101" TagName="PIC-101" ComponentClass="ProcessInstrumentationFunction" ProcessVariable="Pressure">',
      '    <Association ItemID="C101"/>',
      "  </ProcessInstrumentationFunction>",
      "</PlantModel>",
    ].join("\n"),
  },
};

const FLUX_DEFAULT_NETWORK: FluxDiagramRequest["network"] = {
  title: "Central Carbon Glycolysis Slice",
  metabolites: [
    { id: "glc", label: "Glucose" },
    { id: "g6p", label: "G6P" },
    { id: "f6p", label: "F6P" },
    { id: "pyr", label: "Pyruvate" },
    { id: "etoh", label: "Ethanol" },
  ],
  reactions: [
    { id: "HEX1", label: "HEX1", reactants: ["glc"], products: ["g6p"] },
    { id: "PGI", label: "PGI", reversible: true, reactants: ["g6p"], products: ["f6p"] },
    { id: "PYK", label: "PYK", reversible: true, reactants: ["f6p"], products: ["pyr"] },
    { id: "ADH", label: "ADH", reversible: true, reactants: ["pyr"], products: ["etoh"] },
  ],
};

const FLUX_DEFAULT_VALUES: Record<string, number> = {
  HEX1: 10.0,
  PGI: 7.4,
  PYK: -3.5,
  ADH: 6.2,
};

const SBOL_DEFAULT_CONSTRUCT: Extract<SbolDiagramRequest, { mode: "sbol" }>["construct"] = {
  title: "LacI Repressible GFP Reporter",
  parts: [
    { id: "pLac", label: "pLac", role: "promoter" },
    { id: "rbs1", label: "B0034", role: "rbs" },
    { id: "gfp", label: "sfGFP", role: "cds" },
    { id: "term1", label: "B0015", role: "terminator" },
  ],
  regulations: [{ from: "gfp", to: "pLac", type: "repression", label: "Repress" }],
};

const SBGN_DEFAULT_NETWORK: Extract<SbolDiagramRequest, { mode: "sbgn" }>["network"] = {
  title: "MAPK Phosphorylation Step",
  species: [
    { id: "ERK", label: "ERK", kind: "macromolecule" },
    { id: "ERK_P", label: "ERK-P", kind: "macromolecule" },
    { id: "MEK", label: "MEK1", kind: "macromolecule" },
  ],
  processes: [
    {
      id: "phos",
      reactants: ["ERK"],
      products: ["ERK_P"],
      modifiers: [{ species: "MEK", kind: "catalysis" }],
    },
  ],
};

const OMEX_DEFAULT_MANIFEST = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<omexManifest xmlns="http://identifiers.org/combine.specifications/omex-manifest">',
  '  <content location="." format="https://identifiers.org/combine.specifications/omex"/>',
  '  <content location="./model.xml" format="https://identifiers.org/combine.specifications/sbml" master="true"/>',
  "</omexManifest>",
].join("\n");

const OMEX_DEFAULT_FILES = JSON.stringify({ "./model.xml": "<sbml/>" }, null, 2);

const PETAB_DEFAULTS = {
  yaml: [
    "format_version: 1",
    "parameter_file: parameters.tsv",
    "sbml_files: [model.xml]",
    "condition_files: [conditions.tsv]",
    "observable_files: [observables.tsv]",
    "measurement_files: [measurements.tsv]",
  ].join("\n"),
  parametersTsv: [
    "parameterId\tparameterScale\tlowerBound\tupperBound\tnominalValue\testimate",
    "k_cat\tlog10\t0.01\t100.0\t1.5\t1",
  ].join("\n"),
  conditionsTsv: ["conditionId\tconditionName\tS0", "cond_low\tLow\t1.0"].join("\n"),
  observablesTsv: [
    "observableId\tobservableFormula\tobservableTransformation\tnoiseFormula\tnoiseDistribution",
    "obs_P\tP\tlin\t0.05\tnormal",
  ].join("\n"),
  measurementsTsv: ["observableId\tsimulationConditionId\ttime\tmeasurement", "obs_P\tcond_low\t0\t0.0"].join("\n"),
};

// ─────────────────────────────────────────────────────────────────────────────
// Component
// ─────────────────────────────────────────────────────────────────────────────

export default function BioChemStudioPage(): React.ReactElement {
  usePageTitle("BioChem Studio");
  const navigate = useNavigate();
  const { theme } = useTheme();
  const diagramTheme = theme === "dark" ? "dark" : "light";

  const [activeTab, setActiveTab] = useState<BioChemTabId>("balance");

  // ── 1. Reaction Balance State ─────────────────────────────────────────────
  const [balancePresetKey, setBalancePresetKey] = useState<keyof typeof BALANCE_PRESETS>("glycolysis");
  const [balanceReactionsJson, setBalanceReactionsJson] = useState(() =>
    JSON.stringify(BALANCE_PRESETS.glycolysis.reactions, null, 2),
  );
  const [balanceFormulasJson, setBalanceFormulasJson] = useState(() =>
    JSON.stringify(BALANCE_PRESETS.glycolysis.formulas, null, 2),
  );
  const [balanceTolerance, setBalanceTolerance] = useState(BALANCE_PRESETS.glycolysis.tolerance);
  const [balanceLoading, setBalanceLoading] = useState(false);
  const [balanceError, setBalanceError] = useState<string | null>(null);
  const [balanceResult, setBalanceResult] = useState<BiochemBalanceResponse | null>(null);

  // ── 2. Thermodynamic Flash State ──────────────────────────────────────────
  const [flashMode, setFlashMode] = useState<BiochemFlashMode>("PT");
  const [flashModel, setFlashModel] = useState<BiochemFlashModel>("PR");
  const [flashT, setFlashT] = useState(FLASH_PRESETS.PT.T);
  const [flashP, setFlashP] = useState(FLASH_PRESETS.PT.P);
  const [flashHTarget, setFlashHTarget] = useState(FLASH_PRESETS.PT.H_target);
  const [flashSTarget, setFlashSTarget] = useState(FLASH_PRESETS.PT.S_target);
  const [flashFeedZ, setFlashFeedZ] = useState(FLASH_PRESETS.PT.feedZ);
  const [flashComponentsJson, setFlashComponentsJson] = useState(() =>
    JSON.stringify(FLASH_PRESETS.PT.components, null, 2),
  );
  const [flashExtraJson, setFlashExtraJson] = useState("{}");
  const [flashLoading, setFlashLoading] = useState(false);
  const [flashError, setFlashError] = useState<string | null>(null);
  const [flashResult, setFlashResult] = useState<BiochemFlashResponse | null>(null);

  // ── 3. Joback Properties State ────────────────────────────────────────────
  const [jobackMode, setJobackMode] = useState<"smiles" | "groups">("smiles");
  const [jobackSmiles, setJobackSmiles] = useState("CCO");
  const [jobackGroupsJson, setJobackGroupsJson] = useState(() =>
    JSON.stringify({ "-CH3": 1, "-CH2-": 1, "-OH(alcohol)": 1 }, null, 2),
  );
  const [jobackLoading, setJobackLoading] = useState(false);
  const [jobackError, setJobackError] = useState<string | null>(null);
  const [jobackResult, setJobackResult] = useState<BiochemPropertiesResponse | null>(null);

  // ── 4. Fed-Batch dFBA State ───────────────────────────────────────────────
  const [dfbaTEnd, setDfbaTEnd] = useState(String(DFBA_DEFAULT_PAYLOAD.tEnd));
  const [dfbaDt, setDfbaDt] = useState(String(DFBA_DEFAULT_PAYLOAD.dt));
  const [dfbaInitialBiomass, setDfbaInitialBiomass] = useState(String(DFBA_DEFAULT_PAYLOAD.initialBiomass));
  const [dfbaInitialVolume, setDfbaInitialVolume] = useState(String(DFBA_DEFAULT_PAYLOAD.initialVolume ?? 1.0));
  const [dfbaFeedRate, setDfbaFeedRate] = useState(String(DFBA_DEFAULT_PAYLOAD.feedRate ?? 0.05));
  const [dfbaConfigJson, setDfbaConfigJson] = useState(() =>
    JSON.stringify(
      {
        stoichiometry: DFBA_DEFAULT_PAYLOAD.stoichiometry,
        lowerBounds: DFBA_DEFAULT_PAYLOAD.lowerBounds,
        upperBounds: DFBA_DEFAULT_PAYLOAD.upperBounds,
        objective: DFBA_DEFAULT_PAYLOAD.objective,
        biomassFluxIndex: DFBA_DEFAULT_PAYLOAD.biomassFluxIndex,
        metabolites: DFBA_DEFAULT_PAYLOAD.metabolites,
      },
      null,
      2,
    ),
  );
  const [dfbaLoading, setDfbaLoading] = useState(false);
  const [dfbaError, setDfbaError] = useState<string | null>(null);
  const [dfbaResult, setDfbaResult] = useState<BiochemDfbaResponse | null>(null);

  // ── 5. DEXPI P&ID SVG State ───────────────────────────────────────────────
  const [dexpiPresetKey, setDexpiPresetKey] = useState<keyof typeof DEXPI_PRESETS>("bioreactor");
  const [dexpiTitle, setDexpiTitle] = useState(DEXPI_PRESETS.bioreactor.title);
  const [dexpiXml, setDexpiXml] = useState(DEXPI_PRESETS.bioreactor.xml);
  const [dexpiShowStreamTable, setDexpiShowStreamTable] = useState(true);
  const [dexpiShowInlineOverlays, setDexpiShowInlineOverlays] = useState(true);
  const [dexpiLoading, setDexpiLoading] = useState(false);
  const [dexpiError, setDexpiError] = useState<string | null>(null);
  const [dexpiResult, setDexpiResult] = useState<DexpiDiagramResponse | null>(null);

  // ── 6. SBOL / SBGN / Metabolic Flux State ─────────────────────────────────
  const [diagramMode, setDiagramMode] = useState<"flux" | "sbol" | "sbgn">("flux");
  const [fluxUnit, setFluxUnit] = useState("mmol/gDW/h");
  const [fluxNetworkJson, setFluxNetworkJson] = useState(() => JSON.stringify(FLUX_DEFAULT_NETWORK, null, 2));
  const [fluxValues, setFluxValues] = useState<Record<string, number>>(FLUX_DEFAULT_VALUES);
  const [sbolConstructJson, setSbolConstructJson] = useState(() => JSON.stringify(SBOL_DEFAULT_CONSTRUCT, null, 2));
  const [sbgnNetworkJson, setSbgnNetworkJson] = useState(() => JSON.stringify(SBGN_DEFAULT_NETWORK, null, 2));
  const [diagramLoading, setDiagramLoading] = useState(false);
  const [diagramError, setDiagramError] = useState<string | null>(null);
  const [fluxResult, setFluxResult] = useState<FluxDiagramResponse | null>(null);
  const [sbolResult, setSbolResult] = useState<SbolDiagramResponse | null>(null);

  // ── 7. OMEX & PEtab Validation State ──────────────────────────────────────
  const [validationSubTab, setValidationSubTab] = useState<"omex" | "petab">("omex");
  const [omexManifestXml, setOmexManifestXml] = useState(OMEX_DEFAULT_MANIFEST);
  const [omexFilesJson, setOmexFilesJson] = useState(OMEX_DEFAULT_FILES);
  const [omexLoading, setOmexLoading] = useState(false);
  const [omexError, setOmexError] = useState<string | null>(null);
  const [omexResult, setOmexResult] = useState<OmexValidateResponse | null>(null);

  const [petabYaml, setPetabYaml] = useState(PETAB_DEFAULTS.yaml);
  const [petabParams, setPetabParams] = useState(PETAB_DEFAULTS.parametersTsv);
  const [petabConds, setPetabConds] = useState(PETAB_DEFAULTS.conditionsTsv);
  const [petabObs, setPetabObs] = useState(PETAB_DEFAULTS.observablesTsv);
  const [petabMeas, setPetabMeas] = useState(PETAB_DEFAULTS.measurementsTsv);
  const [petabLoading, setPetabLoading] = useState(false);
  const [petabError, setPetabError] = useState<string | null>(null);
  const [petabResult, setPetabResult] = useState<PetabValidateResponse | null>(null);

  // ───────────────────────────────────────────────────────────────────────────
  // Handlers
  // ───────────────────────────────────────────────────────────────────────────

  const applyBalancePreset = useCallback((key: keyof typeof BALANCE_PRESETS) => {
    const p = BALANCE_PRESETS[key];
    setBalancePresetKey(key);
    setBalanceReactionsJson(JSON.stringify(p.reactions, null, 2));
    setBalanceFormulasJson(JSON.stringify(p.formulas, null, 2));
    setBalanceTolerance(p.tolerance);
    setBalanceError(null);
  }, []);

  const handleRunBalance = useCallback(async () => {
    setBalanceLoading(true);
    setBalanceError(null);
    try {
      const reactions = parseJsonInput<
        Array<{ name?: string; reactants: Record<string, number>; products: Record<string, number> }>
      >(balanceReactionsJson, "Reactions");
      const formulas = balanceFormulasJson.trim()
        ? parseJsonInput<Record<string, string>>(balanceFormulasJson, "Formulas")
        : undefined;
      const tol = Number(balanceTolerance);
      const data = await checkBiochemBalance({
        reactions,
        ...(formulas ? { formulas } : {}),
        ...(Number.isFinite(tol) && tol > 0 ? { tolerance: tol } : {}),
      });
      setBalanceResult(data);
    } catch (err) {
      setBalanceError(getApiErrorMessage(err, "Failed to evaluate reaction balance"));
    } finally {
      setBalanceLoading(false);
    }
  }, [balanceReactionsJson, balanceFormulasJson, balanceTolerance]);

  const applyFlashModePreset = useCallback((nextMode: BiochemFlashMode) => {
    const preset = FLASH_PRESETS[nextMode];
    setFlashMode(nextMode);
    setFlashModel(preset.model);
    setFlashT(preset.T);
    setFlashP(preset.P);
    setFlashHTarget(preset.H_target);
    setFlashSTarget(preset.S_target);
    setFlashFeedZ(preset.feedZ);
    setFlashComponentsJson(JSON.stringify(preset.components, null, 2));
    setFlashExtraJson(JSON.stringify(preset.extraOptions ?? {}, null, 2));
    setFlashError(null);
  }, []);

  const handleRunFlash = useCallback(async () => {
    setFlashLoading(true);
    setFlashError(null);
    try {
      const components = parseJsonInput<BiochemFlashRequest["components"]>(flashComponentsJson, "Components");
      const feedZ = parseJsonInput<number[]>(flashFeedZ, "Feed mole fractions");
      const extraOptions = flashExtraJson.trim()
        ? parseJsonInput<Record<string, unknown>>(flashExtraJson, "Extra options")
        : {};
      const P = Number(flashP);
      const payload: BiochemFlashRequest = {
        mode: flashMode,
        model: flashModel,
        components,
        feedZ,
        P,
        ...extraOptions,
      };
      if (flashMode === "PT" || flashMode === "VLLE") {
        payload.T = Number(flashT);
      } else if (flashMode === "PH") {
        payload.H_target = Number(flashHTarget);
      } else if (flashMode === "PS") {
        payload.S_target = Number(flashSTarget);
      }
      const res = await solveBiochemFlash(payload);
      setFlashResult(res);
    } catch (err) {
      setFlashError(getApiErrorMessage(err, "Failed to solve thermodynamic flash"));
    } finally {
      setFlashLoading(false);
    }
  }, [
    flashComponentsJson,
    flashFeedZ,
    flashExtraJson,
    flashP,
    flashMode,
    flashModel,
    flashT,
    flashHTarget,
    flashSTarget,
  ]);

  const handleRunJoback = useCallback(async () => {
    setJobackLoading(true);
    setJobackError(null);
    try {
      const data =
        jobackMode === "smiles"
          ? await estimateBiochemProperties({ smiles: jobackSmiles.trim() })
          : await estimateBiochemProperties({
              groups: parseJsonInput<Record<string, number>>(jobackGroupsJson, "Joback groups"),
            });
      setJobackResult(data);
    } catch (err) {
      setJobackError(getApiErrorMessage(err, "Failed to estimate Joback properties"));
    } finally {
      setJobackLoading(false);
    }
  }, [jobackMode, jobackSmiles, jobackGroupsJson]);

  const handleRunDfba = useCallback(async () => {
    setDfbaLoading(true);
    setDfbaError(null);
    try {
      const base = parseJsonInput<
        Pick<
          BiochemDfbaRequest,
          "stoichiometry" | "lowerBounds" | "upperBounds" | "objective" | "biomassFluxIndex" | "metabolites"
        >
      >(dfbaConfigJson, "dFBA network config");
      const data = await runBiochemDfba({
        ...base,
        initialBiomass: Number(dfbaInitialBiomass),
        initialVolume: Number(dfbaInitialVolume),
        feedRate: Number(dfbaFeedRate),
        tEnd: Number(dfbaTEnd),
        dt: Number(dfbaDt),
      });
      setDfbaResult(data);
    } catch (err) {
      setDfbaError(getApiErrorMessage(err, "Failed to run fed-batch dFBA"));
    } finally {
      setDfbaLoading(false);
    }
  }, [dfbaConfigJson, dfbaInitialBiomass, dfbaInitialVolume, dfbaFeedRate, dfbaTEnd, dfbaDt]);

  const applyDexpiPreset = useCallback((key: keyof typeof DEXPI_PRESETS) => {
    setDexpiPresetKey(key);
    setDexpiTitle(DEXPI_PRESETS[key].title);
    setDexpiXml(DEXPI_PRESETS[key].xml);
    setDexpiError(null);
  }, []);

  const handleRenderDexpi = useCallback(async () => {
    setDexpiLoading(true);
    setDexpiError(null);
    try {
      const data = await renderDexpiDiagram({
        xml: dexpiXml,
        ...(dexpiTitle.trim() ? { title: dexpiTitle.trim() } : {}),
        theme: diagramTheme,
        showStreamTable: dexpiShowStreamTable,
        showInlineOverlays: dexpiShowInlineOverlays,
      });
      setDexpiResult(data);
    } catch (err) {
      setDexpiError(getApiErrorMessage(err, "Failed to synthesize DEXPI P&ID SVG"));
    } finally {
      setDexpiLoading(false);
    }
  }, [dexpiXml, dexpiTitle, diagramTheme, dexpiShowStreamTable, dexpiShowInlineOverlays]);

  const handleRenderDiagram = useCallback(async () => {
    setDiagramLoading(true);
    setDiagramError(null);
    try {
      if (diagramMode === "flux") {
        const network = parseJsonInput<FluxDiagramRequest["network"]>(fluxNetworkJson, "Metabolic network");
        const data = await renderFluxDiagram({
          network,
          fluxes: fluxValues,
          options: { theme: diagramTheme, fluxUnit },
        });
        setFluxResult(data);
      } else if (diagramMode === "sbol") {
        const construct = parseJsonInput<Extract<SbolDiagramRequest, { mode: "sbol" }>["construct"]>(
          sbolConstructJson,
          "SBOL construct",
        );
        const data = await renderSbolDiagram({
          mode: "sbol",
          construct,
          options: { theme: diagramTheme },
        });
        setSbolResult(data);
      } else {
        const network = parseJsonInput<Extract<SbolDiagramRequest, { mode: "sbgn" }>["network"]>(
          sbgnNetworkJson,
          "SBGN network",
        );
        const data = await renderSbolDiagram({
          mode: "sbgn",
          network,
          options: { theme: diagramTheme },
        });
        setSbolResult(data);
      }
    } catch (err) {
      setDiagramError(getApiErrorMessage(err, "Failed to render biological diagram"));
    } finally {
      setDiagramLoading(false);
    }
  }, [diagramMode, fluxNetworkJson, fluxValues, diagramTheme, fluxUnit, sbolConstructJson, sbgnNetworkJson]);

  const handleValidateOmex = useCallback(async () => {
    setOmexLoading(true);
    setOmexError(null);
    try {
      const files = omexFilesJson.trim()
        ? parseJsonInput<Record<string, string>>(omexFilesJson, "OMEX archive files")
        : undefined;
      const data = await validateOmex({
        manifestXml: omexManifestXml,
        ...(files ? { files } : {}),
      });
      setOmexResult(data);
    } catch (err) {
      setOmexError(getApiErrorMessage(err, "Failed to validate COMBINE OMEX bundle"));
    } finally {
      setOmexLoading(false);
    }
  }, [omexManifestXml, omexFilesJson]);

  const handleValidatePetab = useCallback(async () => {
    setPetabLoading(true);
    setPetabError(null);
    try {
      const data = await validatePetab({
        yaml: petabYaml,
        parametersTsv: petabParams,
        conditionsTsv: petabConds,
        observablesTsv: petabObs,
        measurementsTsv: petabMeas,
      });
      setPetabResult(data);
    } catch (err) {
      setPetabError(getApiErrorMessage(err, "Failed to validate PEtab problem"));
    } finally {
      setPetabLoading(false);
    }
  }, [petabYaml, petabParams, petabConds, petabObs, petabMeas]);

  // ───────────────────────────────────────────────────────────────────────────
  // Derived data for dFBA Chart & SVG Sanitizers
  // ───────────────────────────────────────────────────────────────────────────

  const dfbaChartData = useMemo(() => {
    if (!dfbaResult) return [];
    const metNames = Object.keys(dfbaResult.metabolites);
    return dfbaResult.times.map((t, idx) => {
      const row: Record<string, number> = {
        time: Number(t.toFixed(3)),
        biomass: Number((dfbaResult.biomass[idx] ?? 0).toFixed(4)),
        volume: Number((dfbaResult.volume[idx] ?? 0).toFixed(4)),
      };
      for (const m of metNames) {
        row[m] = Number((dfbaResult.metabolites[m]?.[idx] ?? 0).toFixed(4));
      }
      return row;
    });
  }, [dfbaResult]);

  const dfbaMetaboliteNames = useMemo(() => (dfbaResult ? Object.keys(dfbaResult.metabolites) : []), [dfbaResult]);

  const sanitizedDexpiSvg = useMemo(
    () => (dexpiResult?.diagram.svg ? sanitizeSvg(dexpiResult.diagram.svg) : ""),
    [dexpiResult],
  );

  const activeDiagramSvgRaw = diagramMode === "flux" ? (fluxResult?.svg ?? "") : (sbolResult?.svg ?? "");
  const sanitizedBioDiagramSvg = useMemo(() => sanitizeSvg(activeDiagramSvgRaw), [activeDiagramSvgRaw]);

  const parsedFlashComponents = useMemo(() => {
    try {
      return JSON.parse(flashComponentsJson) as Array<{ name?: string }>;
    } catch {
      return [];
    }
  }, [flashComponentsJson]);

  return (
    <PageRoot>
      <PageHeader
        title="BioChem Studio"
        icon={<BeakerIcon size={18} />}
        subtitle="Stoichiometry, multi-phase thermodynamic flash, Joback properties, fed-batch dFBA, DEXPI P&ID & SBOL/SBGN"
        back={() => navigate(-1)}
        actions={
          <div style={{ display: "flex", gap: 8 }}>
            <Button size="small" onClick={() => navigate("/editor")}>
              ModelScript Editor
            </Button>
            <Button size="small" onClick={() => navigate("/packages")}>
              Packages
            </Button>
          </div>
        }
      />

      <StudioContainer>
        <TabBar role="tablist" aria-label="BioChem Studio tools">
          {BIOCHEM_TABS.map((tab) => (
            <TabButton
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              $active={activeTab === tab.id}
              onClick={() => setActiveTab(tab.id)}
            >
              <span>{tab.label}</span>
              <TabBadge>{tab.badge}</TabBadge>
            </TabButton>
          ))}
        </TabBar>

        {/* 1. Reaction Balance */}
        {activeTab === "balance" && (
          <SplitGrid>
            <Panel>
              <PanelHeader>
                <PanelTitle>Stoichiometric &amp; Elemental Balance</PanelTitle>
                <Button
                  size="small"
                  variant="primary"
                  leadingVisual={PlayIcon}
                  disabled={balanceLoading}
                  onClick={() => void handleRunBalance()}
                >
                  {balanceLoading ? "Checking..." : "Verify Balance"}
                </Button>
              </PanelHeader>
              <MutedNote>
                Verifies atom-by-atom mass &amp; net charge conservation and computes matrix rank, conserved moieties
                (left nullspace), and steady-state flux modes (right nullspace).
              </MutedNote>
              <PresetRow>
                {(Object.keys(BALANCE_PRESETS) as Array<keyof typeof BALANCE_PRESETS>).map((key) => (
                  <ChipButton
                    key={key}
                    type="button"
                    $active={balancePresetKey === key}
                    onClick={() => applyBalancePreset(key)}
                  >
                    {BALANCE_PRESETS[key].label}
                  </ChipButton>
                ))}
              </PresetRow>
              <FieldLabel>
                Reactions JSON
                <CodeTextarea
                  rows={10}
                  value={balanceReactionsJson}
                  onChange={(e) => setBalanceReactionsJson(e.target.value)}
                />
              </FieldLabel>
              <FieldLabel>
                Chemical Formulas JSON
                <CodeTextarea
                  rows={5}
                  value={balanceFormulasJson}
                  onChange={(e) => setBalanceFormulasJson(e.target.value)}
                />
              </FieldLabel>
              <FieldLabel>
                Numerical Tolerance
                <TextInput value={balanceTolerance} onChange={(e) => setBalanceTolerance(e.target.value)} />
              </FieldLabel>
              {balanceError && (
                <StatusBanner $tone="fail">
                  <AlertIcon size={14} />
                  <span>{balanceError}</span>
                </StatusBanner>
              )}
            </Panel>

            <Panel>
              <PanelHeader>
                <PanelTitle>Balance &amp; Nullspace Results</PanelTitle>
              </PanelHeader>
              {!balanceResult ? (
                <MutedNote>
                  Select a preset or edit the reaction network and click &ldquo;Verify Balance&rdquo;.
                </MutedNote>
              ) : (
                <>
                  <StatusBanner $tone={balanceResult.balanced ? "pass" : "fail"}>
                    {balanceResult.balanced ? <CheckCircleFillIcon size={14} /> : <AlertIcon size={14} />}
                    <span>
                      {balanceResult.balanced
                        ? "All reactions satisfy elemental & charge conservation."
                        : `Imbalanced reaction indices: ${balanceResult.balance?.imbalancedIndices.join(", ") ?? "detected"}`}
                    </span>
                  </StatusBanner>
                  <KpiGrid>
                    <KpiCard>
                      <KpiLabel>Matrix Rank</KpiLabel>
                      <KpiValue>{balanceResult.stoichiometry.rank}</KpiValue>
                    </KpiCard>
                    <KpiCard>
                      <KpiLabel>Species / Reactions</KpiLabel>
                      <KpiValue>
                        {balanceResult.stoichiometry.numSpecies} × {balanceResult.stoichiometry.numReactions}
                      </KpiValue>
                    </KpiCard>
                    <KpiCard>
                      <KpiLabel>Conserved Moieties</KpiLabel>
                      <KpiValue>{balanceResult.stoichiometry.conservedMoieties.length}</KpiValue>
                    </KpiCard>
                    <KpiCard>
                      <KpiLabel>Steady-State Modes</KpiLabel>
                      <KpiValue>{balanceResult.stoichiometry.steadyStateFluxModes.length}</KpiValue>
                    </KpiCard>
                  </KpiGrid>
                  {balanceResult.balance && (
                    <DataTable>
                      <thead>
                        <tr>
                          <th>Reaction</th>
                          <th>Status</th>
                          <th>Charge Δ</th>
                          <th>Diagnostics</th>
                        </tr>
                      </thead>
                      <tbody>
                        {balanceResult.balance.results.map((r, i) => (
                          <tr key={`${r.name ?? "rxn"}-${i}`}>
                            <td>{r.name ?? `Reaction ${i}`}</td>
                            <td style={{ color: r.balanced ? "var(--ms-status-pass-fg)" : "var(--ms-status-fail-fg)" }}>
                              {r.balanced ? "BALANCED" : "IMBALANCED"}
                            </td>
                            <td>{r.chargeImbalance}</td>
                            <td>{r.diagnostics.length > 0 ? r.diagnostics.join(" ") : "OK"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </DataTable>
                  )}
                  <JsonPre>{JSON.stringify(balanceResult, null, 2)}</JsonPre>
                </>
              )}
            </Panel>
          </SplitGrid>
        )}

        {/* 2. PT/PH/PS/VLLE Flash */}
        {activeTab === "flash" && (
          <SplitGrid>
            <Panel>
              <PanelHeader>
                <PanelTitle>Thermodynamic Flash Solver</PanelTitle>
                <Button
                  size="small"
                  variant="primary"
                  leadingVisual={PlayIcon}
                  disabled={flashLoading}
                  onClick={() => void handleRunFlash()}
                >
                  {flashLoading ? "Solving..." : `Solve ${flashMode} Flash`}
                </Button>
              </PanelHeader>
              <PresetRow>
                {(["PT", "PH", "PS", "VLLE"] as BiochemFlashMode[]).map((mode) => (
                  <ChipButton
                    key={mode}
                    type="button"
                    $active={flashMode === mode}
                    onClick={() => applyFlashModePreset(mode)}
                  >
                    {mode} — {FLASH_PRESETS[mode].label}
                  </ChipButton>
                ))}
              </PresetRow>
              <FieldGrid>
                <FieldLabel>
                  Flash Mode
                  <SelectInput
                    value={flashMode}
                    onChange={(e) => applyFlashModePreset(e.target.value as BiochemFlashMode)}
                  >
                    <option value="PT">PT (Isothermal)</option>
                    <option value="PH">PH (Isenthalpic)</option>
                    <option value="PS">PS (Isentropic)</option>
                    <option value="VLLE">VLLE (3-Phase)</option>
                  </SelectInput>
                </FieldLabel>
                <FieldLabel>
                  EOS / Activity Model
                  <SelectInput value={flashModel} onChange={(e) => setFlashModel(e.target.value as BiochemFlashModel)}>
                    <option value="PR">Peng-Robinson (PR)</option>
                    <option value="SRK">Soave-Redlich-Kwong (SRK)</option>
                    <option value="NRTL">NRTL</option>
                    <option value="Wilson">Wilson</option>
                    <option value="UNIQUAC">UNIQUAC</option>
                    <option value="UNIFAC">UNIFAC</option>
                    <option value="ideal">Ideal</option>
                  </SelectInput>
                </FieldLabel>
                <FieldLabel>
                  Pressure P (Pa)
                  <TextInput value={flashP} onChange={(e) => setFlashP(e.target.value)} />
                </FieldLabel>
                {(flashMode === "PT" || flashMode === "VLLE") && (
                  <FieldLabel>
                    Temperature T (K)
                    <TextInput value={flashT} onChange={(e) => setFlashT(e.target.value)} />
                  </FieldLabel>
                )}
                {flashMode === "PH" && (
                  <FieldLabel>
                    Target Enthalpy H (J/mol)
                    <TextInput value={flashHTarget} onChange={(e) => setFlashHTarget(e.target.value)} />
                  </FieldLabel>
                )}
                {flashMode === "PS" && (
                  <FieldLabel>
                    Target Entropy S (J/mol·K)
                    <TextInput value={flashSTarget} onChange={(e) => setFlashSTarget(e.target.value)} />
                  </FieldLabel>
                )}
              </FieldGrid>
              <FieldLabel>
                Feed Composition z (JSON array)
                <TextInput value={flashFeedZ} onChange={(e) => setFlashFeedZ(e.target.value)} />
              </FieldLabel>
              <FieldLabel>
                Components JSON
                <CodeTextarea
                  rows={8}
                  value={flashComponentsJson}
                  onChange={(e) => setFlashComponentsJson(e.target.value)}
                />
              </FieldLabel>
              <FieldLabel>
                Interaction / Solver Options JSON (kij, tau, alpha, TMin, TMax)
                <CodeTextarea rows={5} value={flashExtraJson} onChange={(e) => setFlashExtraJson(e.target.value)} />
              </FieldLabel>
              {flashError && (
                <StatusBanner $tone="fail">
                  <AlertIcon size={14} />
                  <span>{flashError}</span>
                </StatusBanner>
              )}
            </Panel>

            <Panel>
              <PanelHeader>
                <PanelTitle>Flash Equilibrium Results</PanelTitle>
              </PanelHeader>
              {!flashResult ? (
                <MutedNote>Choose PT, PH, PS, or VLLE mode and click &ldquo;Solve Flash&rdquo;.</MutedNote>
              ) : (
                <>
                  <StatusBanner $tone={flashResult.converged ? "pass" : "warn"}>
                    {flashResult.converged ? <CheckCircleFillIcon size={14} /> : <AlertIcon size={14} />}
                    <span>
                      {flashResult.mode} Flash {flashResult.converged ? "converged" : "did not converge"} in{" "}
                      {flashResult.iterations} iterations · Phase: {flashResult.phase}
                    </span>
                  </StatusBanner>
                  <KpiGrid>
                    <KpiCard>
                      <KpiLabel>Phase Regime</KpiLabel>
                      <KpiValue>{flashResult.phase}</KpiValue>
                    </KpiCard>
                    <KpiCard>
                      <KpiLabel>Vapor Fraction (β)</KpiLabel>
                      <KpiValue>{formatNum(flashResult.vaporFraction, 4)}</KpiValue>
                    </KpiCard>
                    {flashResult.T !== undefined && (
                      <KpiCard>
                        <KpiLabel>Solved T (K)</KpiLabel>
                        <KpiValue>{formatNum(flashResult.T, 2)}</KpiValue>
                      </KpiCard>
                    )}
                    {flashResult.liquid1Fraction !== undefined && (
                      <KpiCard>
                        <KpiLabel>L1 / L2 Split</KpiLabel>
                        <KpiValue>
                          {formatNum(flashResult.liquid1Fraction, 3)} / {formatNum(flashResult.liquid2Fraction, 3)}
                        </KpiValue>
                      </KpiCard>
                    )}
                  </KpiGrid>

                  <DataTable>
                    <thead>
                      <tr>
                        <th>Component</th>
                        {flashResult.x1 ? (
                          <>
                            <th>x1 (Liquid 1)</th>
                            <th>x2 (Liquid 2)</th>
                            <th>y (Vapor)</th>
                          </>
                        ) : (
                          <>
                            <th>x (Liquid)</th>
                            <th>y (Vapor)</th>
                            <th>K-value</th>
                          </>
                        )}
                      </tr>
                    </thead>
                    <tbody>
                      {flashResult.y.map((yi, idx) => (
                        <tr key={idx}>
                          <td>{parsedFlashComponents[idx]?.name ?? `Comp ${idx + 1}`}</td>
                          {flashResult.x1 ? (
                            <>
                              <td>{formatNum(flashResult.x1[idx], 5)}</td>
                              <td>{formatNum(flashResult.x2?.[idx], 5)}</td>
                              <td>{formatNum(yi, 5)}</td>
                            </>
                          ) : (
                            <>
                              <td>{formatNum(flashResult.x?.[idx], 5)}</td>
                              <td>{formatNum(yi, 5)}</td>
                              <td>{formatNum(flashResult.K?.[idx], 4)}</td>
                            </>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </DataTable>
                  <JsonPre>{JSON.stringify(flashResult, null, 2)}</JsonPre>
                </>
              )}
            </Panel>
          </SplitGrid>
        )}

        {/* 3. SMILES Joback Properties */}
        {activeTab === "properties" && (
          <SplitGrid>
            <Panel>
              <PanelHeader>
                <PanelTitle>Joback Group-Contribution Estimator</PanelTitle>
                <Button
                  size="small"
                  variant="primary"
                  leadingVisual={PlayIcon}
                  disabled={jobackLoading}
                  onClick={() => void handleRunJoback()}
                >
                  {jobackLoading ? "Estimating..." : "Estimate Properties"}
                </Button>
              </PanelHeader>
              <MutedNote>
                Estimates normal boiling point (Tb), critical constants (Tc, Pc), acentric factor (ω), and ideal-gas Cp
                polynomial coefficients from SMILES strings or explicit Joback functional groups.
              </MutedNote>
              <PresetRow>
                {JOBACK_PRESETS.map((p) => (
                  <ChipButton
                    key={p.label}
                    type="button"
                    $active={jobackMode === p.mode && (p.mode === "smiles" ? jobackSmiles === p.smiles : false)}
                    onClick={() => {
                      setJobackMode(p.mode);
                      setJobackSmiles(p.smiles);
                      setJobackGroupsJson(JSON.stringify(p.groups, null, 2));
                      setJobackError(null);
                    }}
                  >
                    {p.label}
                  </ChipButton>
                ))}
              </PresetRow>
              <FieldLabel>
                Input Mode
                <SelectInput value={jobackMode} onChange={(e) => setJobackMode(e.target.value as "smiles" | "groups")}>
                  <option value="smiles">SMILES String</option>
                  <option value="groups">Explicit Joback Group Counts (JSON)</option>
                </SelectInput>
              </FieldLabel>
              {jobackMode === "smiles" ? (
                <FieldLabel>
                  SMILES String
                  <TextInput
                    value={jobackSmiles}
                    onChange={(e) => setJobackSmiles(e.target.value)}
                    placeholder="e.g. CCO, CC(=O)OCC, Oc1ccccc1"
                  />
                </FieldLabel>
              ) : (
                <FieldLabel>
                  Joback Functional Groups JSON
                  <CodeTextarea
                    rows={7}
                    value={jobackGroupsJson}
                    onChange={(e) => setJobackGroupsJson(e.target.value)}
                  />
                </FieldLabel>
              )}
              {jobackError && (
                <StatusBanner $tone="fail">
                  <AlertIcon size={14} />
                  <span>{jobackError}</span>
                </StatusBanner>
              )}
            </Panel>

            <Panel>
              <PanelTitle>Estimated Thermophysical Properties</PanelTitle>
              {!jobackResult ? (
                <MutedNote>
                  Enter a SMILES string or functional groups and click &ldquo;Estimate Properties&rdquo;.
                </MutedNote>
              ) : (
                <>
                  <KpiGrid>
                    <KpiCard>
                      <KpiLabel>Boiling Point Tb</KpiLabel>
                      <KpiValue>{formatNum(jobackResult.Tb, 2)} K</KpiValue>
                    </KpiCard>
                    <KpiCard>
                      <KpiLabel>Critical Temp Tc</KpiLabel>
                      <KpiValue>{formatNum(jobackResult.Tc, 2)} K</KpiValue>
                    </KpiCard>
                    <KpiCard>
                      <KpiLabel>Critical Pressure Pc</KpiLabel>
                      <KpiValue>{formatNum(jobackResult.Pc / 1e5, 2)} bar</KpiValue>
                    </KpiCard>
                    <KpiCard>
                      <KpiLabel>Acentric Factor ω</KpiLabel>
                      <KpiValue>{formatNum(jobackResult.omega, 4)}</KpiValue>
                    </KpiCard>
                  </KpiGrid>
                  <DataTable>
                    <thead>
                      <tr>
                        <th>Functional Group</th>
                        <th>Count</th>
                      </tr>
                    </thead>
                    <tbody>
                      {Object.entries(jobackResult.groups).map(([grp, count]) => (
                        <tr key={grp}>
                          <td>{grp}</td>
                          <td>{count}</td>
                        </tr>
                      ))}
                    </tbody>
                  </DataTable>
                  <div style={{ fontSize: 12, color: "var(--ms-text-2)", fontFamily: "var(--ms-font-mono)" }}>
                    Cp(T) coeffs [a0, a1, a2, a3]: [{jobackResult.cpCoeffs.map((c) => formatNum(c, 4)).join(", ")}]
                  </div>
                  <JsonPre>{JSON.stringify(jobackResult, null, 2)}</JsonPre>
                </>
              )}
            </Panel>
          </SplitGrid>
        )}

        {/* 4. Fed-Batch dFBA */}
        {activeTab === "dfba" && (
          <SplitGrid>
            <Panel>
              <PanelHeader>
                <PanelTitle>Fed-Batch Dynamic FBA (dFBA)</PanelTitle>
                <Button
                  size="small"
                  variant="primary"
                  leadingVisual={PulseIcon}
                  disabled={dfbaLoading}
                  onClick={() => void handleRunDfba()}
                >
                  {dfbaLoading ? "Simulating..." : "Run Fed-Batch dFBA"}
                </Button>
              </PanelHeader>
              <PresetRow>
                <ChipButton
                  type="button"
                  onClick={() => {
                    setDfbaFeedRate("0.05");
                    setDfbaTEnd("4.0");
                    setDfbaDt("0.2");
                    setDfbaInitialBiomass("0.5");
                    setDfbaInitialVolume("1.0");
                  }}
                >
                  Fed-Batch Yeast Overflow (F=0.05 L/h)
                </ChipButton>
                <ChipButton
                  type="button"
                  onClick={() => {
                    setDfbaFeedRate("0");
                    setDfbaTEnd("4.0");
                    setDfbaDt("0.2");
                    setDfbaInitialBiomass("0.5");
                    setDfbaInitialVolume("1.0");
                  }}
                >
                  Batch Culture (F=0)
                </ChipButton>
              </PresetRow>
              <FieldGrid>
                <FieldLabel>
                  Horizon tEnd (h)
                  <TextInput value={dfbaTEnd} onChange={(e) => setDfbaTEnd(e.target.value)} />
                </FieldLabel>
                <FieldLabel>
                  Step dt (h)
                  <TextInput value={dfbaDt} onChange={(e) => setDfbaDt(e.target.value)} />
                </FieldLabel>
                <FieldLabel>
                  Initial Biomass (gDW/L)
                  <TextInput value={dfbaInitialBiomass} onChange={(e) => setDfbaInitialBiomass(e.target.value)} />
                </FieldLabel>
                <FieldLabel>
                  Initial Volume (L)
                  <TextInput value={dfbaInitialVolume} onChange={(e) => setDfbaInitialVolume(e.target.value)} />
                </FieldLabel>
                <FieldLabel>
                  Feed Rate F (L/h)
                  <TextInput value={dfbaFeedRate} onChange={(e) => setDfbaFeedRate(e.target.value)} />
                </FieldLabel>
              </FieldGrid>
              <FieldLabel>
                Stoichiometric Model, Bounds &amp; Extracellular Metabolites JSON
                <CodeTextarea rows={14} value={dfbaConfigJson} onChange={(e) => setDfbaConfigJson(e.target.value)} />
              </FieldLabel>
              {dfbaError && (
                <StatusBanner $tone="fail">
                  <AlertIcon size={14} />
                  <span>{dfbaError}</span>
                </StatusBanner>
              )}
            </Panel>

            <Panel>
              <PanelTitle>Bioreactor Trajectories &amp; Growth Kinetics</PanelTitle>
              {!dfbaResult ? (
                <MutedNote>
                  Configure fed-batch bioreactor parameters and click &ldquo;Run Fed-Batch dFBA&rdquo;.
                </MutedNote>
              ) : (
                <>
                  <KpiGrid>
                    <KpiCard>
                      <KpiLabel>Feasible LP Steps</KpiLabel>
                      <KpiValue>{dfbaResult.feasibleSteps}</KpiValue>
                    </KpiCard>
                    <KpiCard>
                      <KpiLabel>Final Biomass</KpiLabel>
                      <KpiValue>{formatNum(dfbaResult.biomass[dfbaResult.biomass.length - 1], 3)} gDW/L</KpiValue>
                    </KpiCard>
                    <KpiCard>
                      <KpiLabel>Final Volume</KpiLabel>
                      <KpiValue>{formatNum(dfbaResult.volume[dfbaResult.volume.length - 1], 3)} L</KpiValue>
                    </KpiCard>
                    <KpiCard>
                      <KpiLabel>Max Growth Rate μ</KpiLabel>
                      <KpiValue>{formatNum(Math.max(...dfbaResult.growthRates, 0), 3)} 1/h</KpiValue>
                    </KpiCard>
                  </KpiGrid>

                  <div style={{ width: "100%", height: 280 }}>
                    <ResponsiveContainer width="100%" height="100%">
                      <LineChart data={dfbaChartData} margin={{ top: 8, right: 16, left: 0, bottom: 8 }}>
                        <CartesianGrid strokeDasharray="3 3" stroke="var(--ms-divider)" />
                        <XAxis dataKey="time" stroke="var(--ms-text-2)" fontSize={11} />
                        <YAxis stroke="var(--ms-text-2)" fontSize={11} />
                        <Tooltip
                          contentStyle={{
                            background: "var(--ms-bg-elv)",
                            border: "1px solid var(--ms-border)",
                            borderRadius: 8,
                            color: "var(--ms-text-1)",
                            fontSize: 12,
                          }}
                        />
                        <Legend wrapperStyle={{ fontSize: 12 }} />
                        <Line
                          type="monotone"
                          dataKey="biomass"
                          name="Biomass (gDW/L)"
                          stroke="#10b981"
                          dot={false}
                          strokeWidth={2}
                        />
                        <Line
                          type="monotone"
                          dataKey="volume"
                          name="Volume (L)"
                          stroke="#38bdf8"
                          dot={false}
                          strokeWidth={2}
                        />
                        {dfbaMetaboliteNames.map((met, idx) => (
                          <Line
                            key={met}
                            type="monotone"
                            dataKey={met}
                            name={met}
                            stroke={idx % 2 === 0 ? "#f59e0b" : "#a855f7"}
                            dot={false}
                            strokeWidth={2}
                          />
                        ))}
                      </LineChart>
                    </ResponsiveContainer>
                  </div>

                  <JsonPre>{JSON.stringify(dfbaResult, null, 2)}</JsonPre>
                </>
              )}
            </Panel>
          </SplitGrid>
        )}

        {/* 5. DEXPI P&ID SVG */}
        {activeTab === "dexpi" && (
          <SplitGrid>
            <Panel>
              <PanelHeader>
                <PanelTitle>DEXPI / Proteus XML P&amp;ID Synthesis</PanelTitle>
                <Button
                  size="small"
                  variant="primary"
                  leadingVisual={WorkflowIcon}
                  disabled={dexpiLoading}
                  onClick={() => void handleRenderDexpi()}
                >
                  {dexpiLoading ? "Synthesizing..." : "Render P&ID SVG"}
                </Button>
              </PanelHeader>
              <PresetRow>
                {(Object.keys(DEXPI_PRESETS) as Array<keyof typeof DEXPI_PRESETS>).map((key) => (
                  <ChipButton
                    key={key}
                    type="button"
                    $active={dexpiPresetKey === key}
                    onClick={() => applyDexpiPreset(key)}
                  >
                    {DEXPI_PRESETS[key].label}
                  </ChipButton>
                ))}
              </PresetRow>
              <FieldLabel>
                Diagram Title
                <TextInput value={dexpiTitle} onChange={(e) => setDexpiTitle(e.target.value)} />
              </FieldLabel>
              <div style={{ display: "flex", gap: 16, flexWrap: "wrap", fontSize: 12.5 }}>
                <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <input
                    type="checkbox"
                    checked={dexpiShowStreamTable}
                    onChange={(e) => setDexpiShowStreamTable(e.target.checked)}
                  />
                  Show stream table
                </label>
                <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <input
                    type="checkbox"
                    checked={dexpiShowInlineOverlays}
                    onChange={(e) => setDexpiShowInlineOverlays(e.target.checked)}
                  />
                  Show inline overlays
                </label>
              </div>
              <FieldLabel>
                DEXPI Proteus XML
                <CodeTextarea rows={14} value={dexpiXml} onChange={(e) => setDexpiXml(e.target.value)} />
              </FieldLabel>
              {dexpiError && (
                <StatusBanner $tone="fail">
                  <AlertIcon size={14} />
                  <span>{dexpiError}</span>
                </StatusBanner>
              )}
            </Panel>

            <Panel>
              <PanelHeader>
                <PanelTitle>ISA-5.1 P&amp;ID Diagram</PanelTitle>
                {dexpiResult?.diagram.svg && (
                  <Button
                    size="small"
                    leadingVisual={DownloadIcon}
                    onClick={() => downloadSvgFile("dexpi-pid.svg", dexpiResult.diagram.svg)}
                  >
                    Export SVG
                  </Button>
                )}
              </PanelHeader>
              {!dexpiResult ? (
                <MutedNote>Select a DEXPI Proteus XML preset and click &ldquo;Render P&amp;ID SVG&rdquo;.</MutedNote>
              ) : (
                <>
                  <KpiGrid>
                    <KpiCard>
                      <KpiLabel>Equipment</KpiLabel>
                      <KpiValue>{dexpiResult.pid.equipment.length}</KpiValue>
                    </KpiCard>
                    <KpiCard>
                      <KpiLabel>Piping Segments</KpiLabel>
                      <KpiValue>{dexpiResult.pid.pipingNetworkSegments.length}</KpiValue>
                    </KpiCard>
                    <KpiCard>
                      <KpiLabel>Instruments</KpiLabel>
                      <KpiValue>{dexpiResult.pid.instrumentationFunctions.length}</KpiValue>
                    </KpiCard>
                    <KpiCard>
                      <KpiLabel>Layout Nodes / Edges</KpiLabel>
                      <KpiValue>
                        {dexpiResult.diagram.nodes.length} / {dexpiResult.diagram.edges.length}
                      </KpiValue>
                    </KpiCard>
                  </KpiGrid>
                  {sanitizedDexpiSvg && <SvgFrame dangerouslySetInnerHTML={{ __html: sanitizedDexpiSvg }} />}
                  <JsonPre>{JSON.stringify(dexpiResult.pid, null, 2)}</JsonPre>
                </>
              )}
            </Panel>
          </SplitGrid>
        )}

        {/* 6. SBOL / Metabolic Flux Diagrams */}
        {activeTab === "diagrams" && (
          <SplitGrid>
            <Panel>
              <PanelHeader>
                <PanelTitle>SBOL / SBGN / Metabolic Flux Diagrams</PanelTitle>
                <Button
                  size="small"
                  variant="primary"
                  leadingVisual={WorkflowIcon}
                  disabled={diagramLoading}
                  onClick={() => void handleRenderDiagram()}
                >
                  {diagramLoading ? "Rendering..." : "Render Diagram"}
                </Button>
              </PanelHeader>
              <PresetRow>
                <ChipButton type="button" $active={diagramMode === "flux"} onClick={() => setDiagramMode("flux")}>
                  Metabolic Flux (Escher-style)
                </ChipButton>
                <ChipButton type="button" $active={diagramMode === "sbol"} onClick={() => setDiagramMode("sbol")}>
                  SBOL Visual (5&prime;&rarr;3&prime;)
                </ChipButton>
                <ChipButton type="button" $active={diagramMode === "sbgn"} onClick={() => setDiagramMode("sbgn")}>
                  SBGN Process Description
                </ChipButton>
              </PresetRow>

              {diagramMode === "flux" && (
                <>
                  <FieldLabel>
                    Flux Unit
                    <TextInput value={fluxUnit} onChange={(e) => setFluxUnit(e.target.value)} />
                  </FieldLabel>
                  <FieldGrid>
                    {Object.entries(fluxValues).map(([rxnId, val]) => (
                      <FieldLabel key={rxnId}>
                        Flux {rxnId}
                        <TextInput
                          type="number"
                          step="0.5"
                          value={val}
                          onChange={(e) => setFluxValues((prev) => ({ ...prev, [rxnId]: Number(e.target.value) || 0 }))}
                        />
                      </FieldLabel>
                    ))}
                  </FieldGrid>
                  <FieldLabel>
                    Metabolic Network JSON
                    <CodeTextarea
                      rows={11}
                      value={fluxNetworkJson}
                      onChange={(e) => setFluxNetworkJson(e.target.value)}
                    />
                  </FieldLabel>
                </>
              )}

              {diagramMode === "sbol" && (
                <FieldLabel>
                  SBOL Construct JSON (parts &amp; regulations)
                  <CodeTextarea
                    rows={14}
                    value={sbolConstructJson}
                    onChange={(e) => setSbolConstructJson(e.target.value)}
                  />
                </FieldLabel>
              )}

              {diagramMode === "sbgn" && (
                <FieldLabel>
                  SBGN Process Network JSON (species &amp; processes)
                  <CodeTextarea
                    rows={14}
                    value={sbgnNetworkJson}
                    onChange={(e) => setSbgnNetworkJson(e.target.value)}
                  />
                </FieldLabel>
              )}

              {diagramError && (
                <StatusBanner $tone="fail">
                  <AlertIcon size={14} />
                  <span>{diagramError}</span>
                </StatusBanner>
              )}
            </Panel>

            <Panel>
              <PanelHeader>
                <PanelTitle>
                  {diagramMode === "flux"
                    ? "Metabolic Flux Map"
                    : diagramMode === "sbol"
                      ? "SBOL Visual Construct"
                      : "SBGN Process Description"}
                </PanelTitle>
                {activeDiagramSvgRaw && (
                  <Button
                    size="small"
                    leadingVisual={DownloadIcon}
                    onClick={() => downloadSvgFile(`biochem-${diagramMode}.svg`, activeDiagramSvgRaw)}
                  >
                    Export SVG
                  </Button>
                )}
              </PanelHeader>
              {!sanitizedBioDiagramSvg ? (
                <MutedNote>Choose a pathway or construct preset and click &ldquo;Render Diagram&rdquo;.</MutedNote>
              ) : (
                <>
                  <SvgFrame dangerouslySetInnerHTML={{ __html: sanitizedBioDiagramSvg }} />
                  <JsonPre>
                    {JSON.stringify(
                      diagramMode === "flux"
                        ? {
                            title: fluxResult?.title,
                            maxAbsFlux: fluxResult?.maxAbsFlux,
                            fluxUnit: fluxResult?.fluxUnit,
                            nodes: fluxResult?.nodes.length,
                            edges: fluxResult?.edges.length,
                          }
                        : {
                            mode: sbolResult?.mode,
                            title: sbolResult?.title,
                            nodes: sbolResult?.nodes.length,
                            edges: sbolResult?.edges.length,
                          },
                      null,
                      2,
                    )}
                  </JsonPre>
                </>
              )}
            </Panel>
          </SplitGrid>
        )}

        {/* 7. OMEX & PEtab Validation */}
        {activeTab === "validation" && (
          <SplitGrid>
            <Panel>
              <PanelHeader>
                <PanelTitle>COMBINE OMEX &amp; PEtab Standards Validator</PanelTitle>
                <Button
                  size="small"
                  variant="primary"
                  leadingVisual={PlayIcon}
                  disabled={validationSubTab === "omex" ? omexLoading : petabLoading}
                  onClick={() => void (validationSubTab === "omex" ? handleValidateOmex() : handleValidatePetab())}
                >
                  {validationSubTab === "omex"
                    ? omexLoading
                      ? "Validating..."
                      : "Validate OMEX"
                    : petabLoading
                      ? "Validating..."
                      : "Validate PEtab"}
                </Button>
              </PanelHeader>
              <PresetRow>
                <ChipButton
                  type="button"
                  $active={validationSubTab === "omex"}
                  onClick={() => setValidationSubTab("omex")}
                >
                  COMBINE .omex Manifest
                </ChipButton>
                <ChipButton
                  type="button"
                  $active={validationSubTab === "petab"}
                  onClick={() => setValidationSubTab("petab")}
                >
                  PEtab Parameter Estimation
                </ChipButton>
              </PresetRow>

              {validationSubTab === "omex" ? (
                <>
                  <FieldLabel>
                    manifest.xml
                    <CodeTextarea
                      rows={8}
                      value={omexManifestXml}
                      onChange={(e) => setOmexManifestXml(e.target.value)}
                    />
                  </FieldLabel>
                  <FieldLabel>
                    Archive Files Map JSON
                    <CodeTextarea rows={5} value={omexFilesJson} onChange={(e) => setOmexFilesJson(e.target.value)} />
                  </FieldLabel>
                  {omexError && (
                    <StatusBanner $tone="fail">
                      <AlertIcon size={14} />
                      <span>{omexError}</span>
                    </StatusBanner>
                  )}
                </>
              ) : (
                <>
                  <FieldLabel>
                    problem.yaml
                    <CodeTextarea rows={5} value={petabYaml} onChange={(e) => setPetabYaml(e.target.value)} />
                  </FieldLabel>
                  <FieldLabel>
                    parameters.tsv
                    <CodeTextarea rows={3} value={petabParams} onChange={(e) => setPetabParams(e.target.value)} />
                  </FieldLabel>
                  <FieldLabel>
                    conditions.tsv
                    <CodeTextarea rows={3} value={petabConds} onChange={(e) => setPetabConds(e.target.value)} />
                  </FieldLabel>
                  <FieldLabel>
                    observables.tsv
                    <CodeTextarea rows={3} value={petabObs} onChange={(e) => setPetabObs(e.target.value)} />
                  </FieldLabel>
                  <FieldLabel>
                    measurements.tsv
                    <CodeTextarea rows={3} value={petabMeas} onChange={(e) => setPetabMeas(e.target.value)} />
                  </FieldLabel>
                  {petabError && (
                    <StatusBanner $tone="fail">
                      <AlertIcon size={14} />
                      <span>{petabError}</span>
                    </StatusBanner>
                  )}
                </>
              )}
            </Panel>

            <Panel>
              <PanelTitle>
                {validationSubTab === "omex" ? "COMBINE OMEX Validation Report" : "PEtab Validation Report"}
              </PanelTitle>
              {validationSubTab === "omex" ? (
                !omexResult ? (
                  <MutedNote>
                    Click &ldquo;Validate OMEX&rdquo; to inspect manifest entries and schema issues.
                  </MutedNote>
                ) : (
                  <>
                    <StatusBanner $tone={omexResult.valid ? "pass" : "fail"}>
                      {omexResult.valid ? <CheckCircleFillIcon size={14} /> : <AlertIcon size={14} />}
                      <span>
                        {omexResult.valid ? "Valid COMBINE OMEX bundle" : "Validation issues found"} ·{" "}
                        {omexResult.entryCount} entries
                      </span>
                    </StatusBanner>
                    <JsonPre>{JSON.stringify(omexResult, null, 2)}</JsonPre>
                  </>
                )
              ) : !petabResult ? (
                <MutedNote>Click &ldquo;Validate PEtab&rdquo; to parse and verify PEtab tables.</MutedNote>
              ) : (
                <>
                  <StatusBanner $tone={petabResult.valid ? "pass" : "fail"}>
                    {petabResult.valid ? <CheckCircleFillIcon size={14} /> : <AlertIcon size={14} />}
                    <span>
                      {petabResult.valid ? "Valid PEtab problem" : "PEtab validation issues found"} ·{" "}
                      {petabResult.counts.parameters} params, {petabResult.counts.measurements} measurements
                    </span>
                  </StatusBanner>
                  <JsonPre>{JSON.stringify(petabResult, null, 2)}</JsonPre>
                </>
              )}
            </Panel>
          </SplitGrid>
        )}
      </StudioContainer>
    </PageRoot>
  );
}
