// SPDX-License-Identifier: AGPL-3.0-or-later

import { useEditorTheme } from "@modelscript/editor/host";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { getVsCodeWebviewApi, useVsCodeHostActions, VsCodeEditorHostProvider } from "./shared/vscode-editor-host.js";

type TelecomViewMode = "fiber" | "otdr" | "mw" | "mpe" | "aas";

interface DocSyncPayload {
  documentUri: string;
  activeFileName: string;
  dialect: string;
  code: string;
  projectFiles?: Record<string, string>;
}

interface FiberSpliceEntry {
  inStrand: number;
  outStrand: number;
  lossDb: number;
  spliceType: "fusion" | "mechanical";
  trayNumber: number;
  operator?: string;
}

interface FiberData {
  title: string;
  inCableName: string;
  outCableName: string;
  inStrandCount: number;
  outStrandCount: number;
  splices: FiberSpliceEntry[];
}

interface OtdrEvent {
  eventNumber: number;
  distanceMeters: number;
  slopeDbPerKm: number;
  spliceLossDb: number;
  reflectanceDb: number;
  eventType: string;
  isEnd?: boolean;
}

interface OtdrData {
  title: string;
  wavelengthNm: number;
  pulseWidthNs: number;
  totalLengthKm: number;
  totalLossDb: number;
  events: OtdrEvent[];
  dataPoints: Array<{ distanceKm: number; powerDb: number }>;
}

interface MicrowaveObstacle {
  distanceKm: number;
  groundElevationMeters: number;
  obstacleHeightMeters: number;
  name: string;
}

interface MicrowaveData {
  title: string;
  frequencyGhz: number;
  pathLengthKm: number;
  txSiteName: string;
  rxSiteName: string;
  txTowerHeightMeters: number;
  rxTowerHeightMeters: number;
  txGroundElevationMeters: number;
  rxGroundElevationMeters: number;
  kFactor: number;
  annualAvailabilityPercent: number;
  fadeMarginDb: number;
  obstacles: MicrowaveObstacle[];
}

interface MpeEmitter {
  id: string;
  name: string;
  x: number;
  y: number;
  z: number;
  azimuthDeg: number;
  tiltDeg: number;
  frequencyMhz: number;
  powerWatts: number;
  gainDbi: number;
  exclusionGenPopMeters: number;
  exclusionOccMeters: number;
}

interface MpeData {
  title: string;
  siteName: string;
  siteType: string;
  maxTerGeneralPop: number;
  maxTerOccupational: number;
  requiredSignage: string;
  emitters: MpeEmitter[];
}

interface AasNodeItem {
  id: string;
  label: string;
  modelType: string;
  semanticId?: string;
  valueType?: string;
  value?: string;
  description?: string;
  children?: AasNodeItem[];
  raw?: Record<string, unknown>;
}

interface AasData {
  packageName: string;
  version: string;
  globalAssetId: string;
  assetKind: string;
  submodels: AasNodeItem[];
}

const vscodeApi = getVsCodeWebviewApi();

const TIA_598_COLORS = [
  { num: 1, name: "Blue", hex: "#2563eb" },
  { num: 2, name: "Orange", hex: "#f97316" },
  { num: 3, name: "Green", hex: "#16a34a" },
  { num: 4, name: "Brown", hex: "#92400e" },
  { num: 5, name: "Slate", hex: "#64748b" },
  { num: 6, name: "White", hex: "#e2e8f0" },
  { num: 7, name: "Red", hex: "#dc2626" },
  { num: 8, name: "Black", hex: "#1e293b" },
  { num: 9, name: "Yellow", hex: "#eab308" },
  { num: 10, name: "Violet", hex: "#9333ea" },
  { num: 11, name: "Rose", hex: "#ec4899" },
  { num: 12, name: "Aqua", hex: "#06b6d4" },
];

function getStrandColor(strand1Based: number) {
  const idx = Math.max(0, strand1Based - 1) % TIA_598_COLORS.length;
  return TIA_598_COLORS[idx]!;
}

const SAMPLE_FIBER: FiberData = {
  title: "Metro Ring Trunk Splice Enclosure SE-04",
  inCableName: "Trunk-North-12F",
  outCableName: "Distribution-East-12F",
  inStrandCount: 12,
  outStrandCount: 12,
  splices: [
    { inStrand: 1, outStrand: 1, lossDb: 0.04, spliceType: "fusion", trayNumber: 1, operator: "A. Rivera" },
    { inStrand: 2, outStrand: 2, lossDb: 0.06, spliceType: "fusion", trayNumber: 1, operator: "A. Rivera" },
    { inStrand: 3, outStrand: 3, lossDb: 0.03, spliceType: "fusion", trayNumber: 1, operator: "A. Rivera" },
    { inStrand: 4, outStrand: 4, lossDb: 0.19, spliceType: "mechanical", trayNumber: 1, operator: "B. Chen" },
    { inStrand: 5, outStrand: 6, lossDb: 0.05, spliceType: "fusion", trayNumber: 2, operator: "A. Rivera" },
    { inStrand: 6, outStrand: 5, lossDb: 0.07, spliceType: "fusion", trayNumber: 2, operator: "A. Rivera" },
    { inStrand: 7, outStrand: 7, lossDb: 0.04, spliceType: "fusion", trayNumber: 2, operator: "A. Rivera" },
    { inStrand: 8, outStrand: 8, lossDb: 0.12, spliceType: "fusion", trayNumber: 2, operator: "B. Chen" },
  ],
};

function buildOtdrCurve(events: OtdrEvent[], totalLengthKm: number): Array<{ distanceKm: number; powerDb: number }> {
  const points: Array<{ distanceKm: number; powerDb: number }> = [];
  const sorted = [...events].sort((a, b) => a.distanceMeters - b.distanceMeters);
  const steps = 80;
  const maxKm = Math.max(1, totalLengthKm);

  for (let i = 0; i <= steps; i++) {
    const km = (i / steps) * maxKm;
    const m = km * 1000;
    let power = -0.32 * km;
    for (const ev of sorted) {
      if (m >= ev.distanceMeters) {
        power -= Math.max(0, ev.spliceLossDb);
      }
      if (Math.abs(m - ev.distanceMeters) <= (maxKm * 1000) / steps && ev.reflectanceDb > -55) {
        const spike = Math.max(0.4, (ev.reflectanceDb + 60) * 0.16);
        points.push({ distanceKm: km, powerDb: Number((power + spike).toFixed(2)) });
      }
    }
    points.push({ distanceKm: Number(km.toFixed(3)), powerDb: Number(power.toFixed(2)) });
  }
  return points;
}

const SAMPLE_OTDR_EVENTS: OtdrEvent[] = [
  {
    eventNumber: 1,
    distanceMeters: 0,
    slopeDbPerKm: 0.34,
    spliceLossDb: 0.0,
    reflectanceDb: -42.5,
    eventType: "Launch Connector",
  },
  {
    eventNumber: 2,
    distanceMeters: 4250,
    slopeDbPerKm: 0.33,
    spliceLossDb: 0.08,
    reflectanceDb: -68.0,
    eventType: "Fusion Splice",
  },
  {
    eventNumber: 3,
    distanceMeters: 9800,
    slopeDbPerKm: 0.35,
    spliceLossDb: 0.42,
    reflectanceDb: -38.2,
    eventType: "Reflective Patch",
  },
  {
    eventNumber: 4,
    distanceMeters: 14600,
    slopeDbPerKm: 0.34,
    spliceLossDb: 0.19,
    reflectanceDb: -66.5,
    eventType: "Macrobend",
  },
  {
    eventNumber: 5,
    distanceMeters: 18500,
    slopeDbPerKm: 0.34,
    spliceLossDb: 0.0,
    reflectanceDb: -14.8,
    eventType: "Fiber End",
    isEnd: true,
  },
];

const SAMPLE_OTDR: OtdrData = {
  title: "Metro Span A-B Bidirectional Trace (SMF-28e+)",
  wavelengthNm: 1550,
  pulseWidthNs: 100,
  totalLengthKm: 18.5,
  totalLossDb: 6.98,
  events: SAMPLE_OTDR_EVENTS,
  dataPoints: buildOtdrCurve(SAMPLE_OTDR_EVENTS, 18.5),
};

const SAMPLE_MICROWAVE: MicrowaveData = {
  title: "18 GHz Backhaul Hop: Ridge-01 to Substation-07",
  frequencyGhz: 18.0,
  pathLengthKm: 24.0,
  txSiteName: "Ridge-01",
  rxSiteName: "Substation-07",
  txTowerHeightMeters: 42,
  rxTowerHeightMeters: 36,
  txGroundElevationMeters: 310,
  rxGroundElevationMeters: 265,
  kFactor: 1.33,
  annualAvailabilityPercent: 99.995,
  fadeMarginDb: 34.2,
  obstacles: [
    { distanceKm: 0, groundElevationMeters: 310, obstacleHeightMeters: 0, name: "TX Pad" },
    { distanceKm: 4.5, groundElevationMeters: 295, obstacleHeightMeters: 12, name: "Pine Canopy" },
    { distanceKm: 10.8, groundElevationMeters: 306, obstacleHeightMeters: 18, name: "Granite Crest" },
    { distanceKm: 16.2, groundElevationMeters: 282, obstacleHeightMeters: 22, name: "Grain Silo" },
    { distanceKm: 21.0, groundElevationMeters: 270, obstacleHeightMeters: 10, name: "Water Tower" },
    { distanceKm: 24.0, groundElevationMeters: 265, obstacleHeightMeters: 0, name: "RX Pad" },
  ],
};

const SAMPLE_MPE: MpeData = {
  title: "Rooftop Macro Sector FCC OET-65 MPE Evaluation",
  siteName: "Metro-Hub-Roof-12",
  siteType: "rooftop",
  maxTerGeneralPop: 82.4,
  maxTerOccupational: 16.5,
  requiredSignage: "Warning (Orange)",
  emitters: [
    {
      id: "ant-alpha",
      name: "Sector Alpha (3.5 GHz CBRS)",
      x: 0,
      y: 0,
      z: 3.2,
      azimuthDeg: 35,
      tiltDeg: -4,
      frequencyMhz: 3550,
      powerWatts: 40,
      gainDbi: 17.5,
      exclusionGenPopMeters: 6.8,
      exclusionOccMeters: 3.1,
    },
    {
      id: "ant-beta",
      name: "Sector Beta (1.9 GHz PCS)",
      x: 6.5,
      y: -3.2,
      z: 3.0,
      azimuthDeg: 155,
      tiltDeg: -3,
      frequencyMhz: 1930,
      powerWatts: 60,
      gainDbi: 16.2,
      exclusionGenPopMeters: 8.2,
      exclusionOccMeters: 3.7,
    },
    {
      id: "ant-gamma",
      name: "Sector Gamma (700 MHz)",
      x: -5.5,
      y: -2.8,
      z: 3.0,
      azimuthDeg: 275,
      tiltDeg: -2,
      frequencyMhz: 734,
      powerWatts: 50,
      gainDbi: 14.5,
      exclusionGenPopMeters: 9.4,
      exclusionOccMeters: 4.2,
    },
  ],
};

const SAMPLE_AAS: AasData = {
  packageName: "@modelscript/smart-pump-drive-aas",
  version: "3.0.2",
  globalAssetId: "https://modelscript.net/assets/drives/vfd-480v-22kw",
  assetKind: "Type",
  submodels: [
    {
      id: "sm-nameplate",
      label: "DigitalNameplate",
      modelType: "Submodel",
      semanticId: "https://admin-shell.io/zvei/nameplate/2/0/Nameplate",
      children: [
        {
          id: "np-mfg",
          label: "ManufacturerName",
          modelType: "MultiLanguageProperty",
          valueType: "xs:string",
          value: "ModelScript Industrial Systems",
        },
        {
          id: "np-prod",
          label: "ManufacturerProductDesignation",
          modelType: "Property",
          valueType: "xs:string",
          value: "MSX-VFD-22kW Variable Frequency Drive",
        },
        {
          id: "np-serial",
          label: "SerialNumber",
          modelType: "Property",
          valueType: "xs:string",
          value: "SN-2026-04918",
        },
      ],
    },
    {
      id: "sm-techdata",
      label: "TechnicalData",
      modelType: "Submodel",
      semanticId: "https://admin-shell.io/ZVEI/TechnicalData/Submodel/1/2",
      children: [
        {
          id: "td-rated-power",
          label: "RatedActivePower",
          modelType: "Property",
          valueType: "xs:double",
          value: "22.0 kW",
          semanticId: "0173-1#02-AAO677#002",
        },
        {
          id: "td-voltage",
          label: "NominalVoltage",
          modelType: "Property",
          valueType: "xs:double",
          value: "480 V AC (3-Phase)",
          semanticId: "0173-1#02-AAB704#005",
        },
        {
          id: "td-efficiency",
          label: "EfficiencyClass",
          modelType: "Property",
          valueType: "xs:string",
          value: "IE4 Super Premium (97.4%)",
        },
      ],
    },
    {
      id: "sm-bom",
      label: "HierarchicalStructures (BOM)",
      modelType: "Submodel",
      semanticId: "https://admin-shell.io/idta/HierarchicalStructures/1/0/Submodel",
      children: [
        {
          id: "bom-igbt",
          label: "IGBT_InverterStage_1200V",
          modelType: "Entity",
          valueType: "Part",
          value: "Qty: 1 | Part #IGBT-1200-45A",
        },
        {
          id: "bom-dclink",
          label: "DCLinkCapacitorBank",
          modelType: "Entity",
          valueType: "Part",
          value: "Qty: 4 | Part #CAP-470UF-900V",
        },
      ],
    },
  ],
};

function tryParseJson(code: string): Record<string, unknown> | null {
  const trimmed = code.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return { items: parsed };
    if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  return null;
}

function detectInitialTab(
  fileName: string,
  dialect: string,
  code: string,
  parsed: Record<string, unknown> | null,
): TelecomViewMode {
  const lowerName = fileName.toLowerCase();
  const lowerDialect = dialect.toLowerCase();
  if (lowerName.endsWith(".otdr") || lowerDialect === "otdr") return "otdr";
  if (lowerName.endsWith(".mw") || lowerDialect === "microwave" || lowerDialect === "mw") return "mw";
  if (lowerName.endsWith(".mpe") || lowerDialect === "mpe") return "mpe";
  if (lowerName.endsWith(".aas") || lowerName.endsWith(".aasx") || lowerDialect === "aas") return "aas";
  if (lowerName.endsWith(".fiber") || lowerDialect === "fiber") return "fiber";

  if (parsed) {
    if (
      "assetAdministrationShells" in parsed ||
      "submodels" in parsed ||
      "globalAssetId" in parsed ||
      "manifest" in parsed
    ) {
      return "aas";
    }
    if ("emitters" in parsed || "maxTerGeneralPop" in parsed || "exclusionGenPopMeters" in parsed) {
      return "mpe";
    }
    if ("obstacles" in parsed || "frequencyGhz" in parsed || "kFactor" in parsed) {
      return "mw";
    }
    if ("events" in parsed || "dataPoints" in parsed || "wavelengthNm" in parsed) {
      return "otdr";
    }
    if ("splices" in parsed || "inStrandCount" in parsed) {
      return "fiber";
    }
  }

  const lowerCode = code.toLowerCase();
  if (/\bsubmodel\b|\bassetadministrationshell\b|\bglobalassetid\b/.test(lowerCode)) return "aas";
  if (/\bmpe\b|\bexclusion\b|\bemitter\b/.test(lowerCode)) return "mpe";
  if (/\bfresnel\b|\bmicrowave\b|\bkfactor\b/.test(lowerCode)) return "mw";
  if (/\botdr\b|\breflectance\b|\bwavelength\b/.test(lowerCode)) return "otdr";
  return "fiber";
}

function parseFiberDslLines(code: string): FiberSpliceEntry[] {
  const splices: FiberSpliceEntry[] = [];
  const lines = code.split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(/splice\s+(\d+)\s*(?:->|to|,)\s*(\d+)(?:[^0-9.-]*([0-9]+(?:\.[0-9]+)?)\s*db)?/i);
    if (m) {
      splices.push({
        inStrand: Number(m[1]),
        outStrand: Number(m[2]),
        lossDb: m[3] ? Number(m[3]) : 0.05,
        spliceType: /mech/i.test(line) ? "mechanical" : "fusion",
        trayNumber: 1,
      });
    }
  }
  return splices;
}

function parseFiberData(parsed: Record<string, unknown> | null, code: string): { data: FiberData; isSample: boolean } {
  if (parsed && Array.isArray(parsed["splices"]) && parsed["splices"].length > 0) {
    const splices: FiberSpliceEntry[] = parsed["splices"]
      .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === "object"))
      .map((s, idx) => ({
        inStrand: Number(s["inStrand"] ?? idx + 1),
        outStrand: Number(s["outStrand"] ?? idx + 1),
        lossDb: Number(s["lossDb"] ?? 0.05),
        spliceType: s["spliceType"] === "mechanical" ? "mechanical" : "fusion",
        trayNumber: Number(s["trayNumber"] ?? 1),
        operator: typeof s["operator"] === "string" ? s["operator"] : undefined,
      }));
    const maxStrand = Math.max(12, ...splices.map((s) => Math.max(s.inStrand, s.outStrand)));
    return {
      isSample: false,
      data: {
        title: String(parsed["title"] ?? "Fiber Splice Matrix"),
        inCableName: String(parsed["inCableName"] ?? "Input Cable"),
        outCableName: String(parsed["outCableName"] ?? "Output Cable"),
        inStrandCount: Number(parsed["inStrandCount"] ?? maxStrand),
        outStrandCount: Number(parsed["outStrandCount"] ?? maxStrand),
        splices,
      },
    };
  }
  const dslSplices = parseFiberDslLines(code);
  if (dslSplices.length > 0) {
    const maxStrand = Math.max(12, ...dslSplices.map((s) => Math.max(s.inStrand, s.outStrand)));
    return {
      isSample: false,
      data: {
        title: "Parsed Fiber Splice Schedule",
        inCableName: "Trunk-In",
        outCableName: "Trunk-Out",
        inStrandCount: maxStrand,
        outStrandCount: maxStrand,
        splices: dslSplices,
      },
    };
  }
  return { isSample: true, data: SAMPLE_FIBER };
}

function parseOtdrData(parsed: Record<string, unknown> | null): { data: OtdrData; isSample: boolean } {
  if (parsed && (Array.isArray(parsed["events"]) || Array.isArray(parsed["dataPoints"]))) {
    const rawEvents = Array.isArray(parsed["events"]) ? parsed["events"] : [];
    const events: OtdrEvent[] = rawEvents
      .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === "object"))
      .map((e, idx) => ({
        eventNumber: Number(e["eventNumber"] ?? idx + 1),
        distanceMeters: Number(e["distanceMeters"] ?? 0),
        slopeDbPerKm: Number(e["slopeDbPerKm"] ?? 0.34),
        spliceLossDb: Number(e["spliceLossDb"] ?? 0),
        reflectanceDb: Number(e["reflectanceDb"] ?? -65),
        eventType: String(e["eventType"] ?? "Event"),
        isEnd: Boolean(e["isEnd"]),
      }));
    const totalLengthKm = Number(parsed["totalLengthKm"] ?? Math.max(1, ...events.map((e) => e.distanceMeters / 1000)));
    const rawPoints = Array.isArray(parsed["dataPoints"])
      ? parsed["dataPoints"]
          .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === "object"))
          .map((p) => ({ distanceKm: Number(p["distanceKm"] ?? 0), powerDb: Number(p["powerDb"] ?? 0) }))
      : buildOtdrCurve(events, totalLengthKm);
    return {
      isSample: false,
      data: {
        title: String(parsed["title"] ?? "OTDR Trace"),
        wavelengthNm: Number(parsed["wavelengthNm"] ?? 1550),
        pulseWidthNs: Number(parsed["pulseWidthNs"] ?? 100),
        totalLengthKm,
        totalLossDb: Number(parsed["totalLossDb"] ?? 0),
        events,
        dataPoints: rawPoints,
      },
    };
  }
  return { isSample: true, data: SAMPLE_OTDR };
}

function parseMicrowaveData(parsed: Record<string, unknown> | null): { data: MicrowaveData; isSample: boolean } {
  if (parsed && (Array.isArray(parsed["obstacles"]) || typeof parsed["frequencyGhz"] === "number")) {
    const obstacles: MicrowaveObstacle[] = Array.isArray(parsed["obstacles"])
      ? parsed["obstacles"]
          .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === "object"))
          .map((o, idx) => ({
            distanceKm: Number(o["distanceKm"] ?? idx),
            groundElevationMeters: Number(o["groundElevationMeters"] ?? 100),
            obstacleHeightMeters: Number(o["obstacleHeightMeters"] ?? 0),
            name: String(o["name"] ?? `Point ${idx + 1}`),
          }))
      : SAMPLE_MICROWAVE.obstacles;
    return {
      isSample: false,
      data: {
        title: String(parsed["title"] ?? "Microwave Fresnel Path Profile"),
        frequencyGhz: Number(parsed["frequencyGhz"] ?? 18.0),
        pathLengthKm: Number(parsed["pathLengthKm"] ?? 24.0),
        txSiteName: String(parsed["txSiteName"] ?? "TX Site"),
        rxSiteName: String(parsed["rxSiteName"] ?? "RX Site"),
        txTowerHeightMeters: Number(parsed["txTowerHeightMeters"] ?? 40),
        rxTowerHeightMeters: Number(parsed["rxTowerHeightMeters"] ?? 35),
        txGroundElevationMeters: Number(
          parsed["txGroundElevationMeters"] ?? obstacles[0]?.groundElevationMeters ?? 200,
        ),
        rxGroundElevationMeters: Number(
          parsed["rxGroundElevationMeters"] ?? obstacles[obstacles.length - 1]?.groundElevationMeters ?? 200,
        ),
        kFactor: Number(parsed["kFactor"] ?? 1.33),
        annualAvailabilityPercent: Number(parsed["annualAvailabilityPercent"] ?? 99.99),
        fadeMarginDb: Number(parsed["fadeMarginDb"] ?? 30),
        obstacles,
      },
    };
  }
  return { isSample: true, data: SAMPLE_MICROWAVE };
}

function parseMpeData(parsed: Record<string, unknown> | null): { data: MpeData; isSample: boolean } {
  if (parsed && Array.isArray(parsed["emitters"]) && parsed["emitters"].length > 0) {
    const emitters: MpeEmitter[] = parsed["emitters"]
      .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === "object"))
      .map((e, idx) => ({
        id: String(e["id"] ?? `emitter-${idx + 1}`),
        name: String(e["name"] ?? `Emitter ${idx + 1}`),
        x: Number(e["x"] ?? 0),
        y: Number(e["y"] ?? 0),
        z: Number(e["z"] ?? 3),
        azimuthDeg: Number(e["azimuthDeg"] ?? 0),
        tiltDeg: Number(e["tiltDeg"] ?? 0),
        frequencyMhz: Number(e["frequencyMhz"] ?? 1900),
        powerWatts: Number(e["powerWatts"] ?? 40),
        gainDbi: Number(e["gainDbi"] ?? 15),
        exclusionGenPopMeters: Number(e["exclusionGenPopMeters"] ?? 6),
        exclusionOccMeters: Number(e["exclusionOccMeters"] ?? 2.8),
      }));
    return {
      isSample: false,
      data: {
        title: String(parsed["title"] ?? "RF MPE Exclusion Zones"),
        siteName: String(parsed["siteName"] ?? "RF Site"),
        siteType: String(parsed["siteType"] ?? "rooftop"),
        maxTerGeneralPop: Number(parsed["maxTerGeneralPop"] ?? 50),
        maxTerOccupational: Number(parsed["maxTerOccupational"] ?? 10),
        requiredSignage: String(parsed["requiredSignage"] ?? "Caution (Yellow)"),
        emitters,
      },
    };
  }
  return { isSample: true, data: SAMPLE_MPE };
}

function normalizeAasElements(rawList: unknown[], prefix: string): AasNodeItem[] {
  return rawList
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .map((item, idx) => {
      const id = String(item["id"] ?? item["idShort"] ?? `${prefix}-${idx}`);
      const label = String(item["idShort"] ?? item["label"] ?? item["name"] ?? id);
      const modelType = String(item["modelType"] ?? "Property");
      const semanticObj = item["semanticId"] as Record<string, unknown> | string | undefined;
      let semanticId: string | undefined;
      if (typeof semanticObj === "string") {
        semanticId = semanticObj;
      } else if (semanticObj && Array.isArray(semanticObj["keys"])) {
        const firstKey = semanticObj["keys"][0] as Record<string, unknown> | undefined;
        if (firstKey?.["value"]) semanticId = String(firstKey["value"]);
      }
      const nested = Array.isArray(item["value"])
        ? normalizeAasElements(item["value"], id)
        : Array.isArray(item["submodelElements"])
          ? normalizeAasElements(item["submodelElements"], id)
          : Array.isArray(item["children"])
            ? normalizeAasElements(item["children"], id)
            : undefined;
      return {
        id,
        label,
        modelType,
        semanticId,
        valueType: item["valueType"] ? String(item["valueType"]) : undefined,
        value: nested ? undefined : item["value"] !== undefined ? String(item["value"]) : undefined,
        description: item["description"] ? String(item["description"]) : undefined,
        children: nested,
        raw: item,
      };
    });
}

function parseAasData(parsed: Record<string, unknown> | null): { data: AasData; isSample: boolean } {
  if (!parsed) return { isSample: true, data: SAMPLE_AAS };

  if (Array.isArray(parsed["submodels"])) {
    const shells = Array.isArray(parsed["assetAdministrationShells"]) ? parsed["assetAdministrationShells"] : [];
    const firstShell = (shells[0] as Record<string, unknown> | undefined) ?? {};
    const assetInfo = (firstShell["assetInformation"] as Record<string, unknown> | undefined) ?? {};
    const submodels: AasNodeItem[] = parsed["submodels"]
      .filter((sm): sm is Record<string, unknown> => Boolean(sm && typeof sm === "object"))
      .map((sm, idx) => {
        const elems = Array.isArray(sm["submodelElements"])
          ? normalizeAasElements(sm["submodelElements"], `sm-${idx}`)
          : Array.isArray(sm["children"])
            ? normalizeAasElements(sm["children"], `sm-${idx}`)
            : [];
        const sem = sm["semanticId"] as Record<string, unknown> | string | undefined;
        let semanticId: string | undefined;
        if (typeof sem === "string") semanticId = sem;
        else if (sem && Array.isArray(sem["keys"])) {
          const firstKey = sem["keys"][0] as Record<string, unknown> | undefined;
          if (firstKey?.["value"]) semanticId = String(firstKey["value"]);
        }
        return {
          id: String(sm["id"] ?? sm["idShort"] ?? `submodel-${idx}`),
          label: String(sm["idShort"] ?? sm["label"] ?? `Submodel ${idx + 1}`),
          modelType: String(sm["modelType"] ?? "Submodel"),
          semanticId,
          children: elems,
          raw: sm,
        };
      });
    return {
      isSample: false,
      data: {
        packageName: String(firstShell["idShort"] ?? parsed["packageName"] ?? "AAS Package"),
        version: String(parsed["version"] ?? "3.0"),
        globalAssetId: String(assetInfo["globalAssetId"] ?? parsed["globalAssetId"] ?? "urn:aas:asset:local"),
        assetKind: String(assetInfo["assetKind"] ?? parsed["assetKind"] ?? "Instance"),
        submodels,
      },
    };
  }

  if (parsed["manifest"] && typeof parsed["manifest"] === "object") {
    const manifest = parsed["manifest"] as Record<string, unknown>;
    const bom = Array.isArray(manifest["bom"]) ? manifest["bom"] : [];
    const submodels: AasNodeItem[] = [
      {
        id: "sm-manifest",
        label: "DigitalNameplate",
        modelType: "Submodel",
        children: [
          {
            id: "np-title",
            label: "Title",
            modelType: "Property",
            valueType: "xs:string",
            value: String(manifest["title"] ?? parsed["packageName"] ?? "Package"),
          },
          {
            id: "np-license",
            label: "License",
            modelType: "Property",
            valueType: "xs:string",
            value: String(manifest["license"] ?? "UNSPECIFIED"),
          },
        ],
      },
    ];
    if (bom.length > 0) {
      submodels.push({
        id: "sm-bom",
        label: "BillOfMaterials",
        modelType: "Submodel",
        children: bom
          .filter((b): b is Record<string, unknown> => Boolean(b && typeof b === "object"))
          .map((b, i) => ({
            id: `bom-${i}`,
            label: String(b["name"] ?? `Part ${i + 1}`),
            modelType: "Entity",
            valueType: String(b["category"] ?? "Part"),
            value: `Qty: ${b["quantity"] ?? 1}${b["partNumber"] ? ` | Part #${b["partNumber"]}` : ""}`,
            raw: b,
          })),
      });
    }
    return {
      isSample: false,
      data: {
        packageName: String(parsed["packageName"] ?? manifest["title"] ?? "AAS Package"),
        version: String(parsed["version"] ?? "1.0.0"),
        globalAssetId: String(manifest["globalAssetId"] ?? "urn:aas:manifest"),
        assetKind: String(parsed["assetKind"] ?? manifest["assetKind"] ?? "Type"),
        submodels,
      },
    };
  }

  return { isSample: true, data: SAMPLE_AAS };
}

const FiberSpliceMatrixView: React.FC<{ data: FiberData }> = ({ data }) => {
  const [selectedIdx, setSelectedIdx] = useState<number>(0);
  const selected = data.splices[selectedIdx] ?? data.splices[0];
  const avgLoss = data.splices.length ? data.splices.reduce((acc, s) => acc + s.lossDb, 0) / data.splices.length : 0;
  const maxLoss = data.splices.length ? Math.max(...data.splices.map((s) => s.lossDb)) : 0;

  const rowH = 26;
  const count = Math.max(data.inStrandCount, data.outStrandCount, 8);
  const svgH = count * rowH + 46;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: "8px" }}>
        <StatBox label="Active Splices" value={`${data.splices.length}`} />
        <StatBox label="Avg Splice Loss" value={`${avgLoss.toFixed(3)} dB`} />
        <StatBox
          label="Max Splice Loss"
          value={`${maxLoss.toFixed(2)} dB`}
          highlight={maxLoss > 0.15 ? "warn" : "ok"}
        />
        <StatBox label="Strand Count" value={`${data.inStrandCount}F -> ${data.outStrandCount}F`} />
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "1.15fr 1fr", gap: "12px", alignItems: "start" }}>
        <div style={cardStyle}>
          <div style={cardHeaderStyle}>
            Port-to-Port Fiber Routing ({data.inCableName} → {data.outCableName})
          </div>
          <svg viewBox={`0 0 540 ${svgH}`} style={{ width: "100%", height: "auto", display: "block" }}>
            <text x="20" y="20" fontSize="11" fontWeight="600" fill="currentColor">
              {data.inCableName}
            </text>
            <text x="415" y="20" fontSize="11" fontWeight="600" fill="currentColor">
              {data.outCableName}
            </text>
            {Array.from({ length: count }).map((_, i) => {
              const strand = i + 1;
              const y = 38 + i * rowH;
              const col = getStrandColor(strand);
              return (
                <g key={`ports-${strand}`}>
                  <rect
                    x="20"
                    y={y - 9}
                    width="105"
                    height="18"
                    rx="4"
                    fill={col.hex}
                    opacity="0.22"
                    stroke={col.hex}
                  />
                  <circle cx="32" cy={y} r="5" fill={col.hex} />
                  <text x="44" y={y + 4} fontSize="10" fill="currentColor">
                    In #{strand} ({col.name})
                  </text>
                  <circle cx="125" cy={y} r="3.5" fill={col.hex} />

                  <circle cx="415" cy={y} r="3.5" fill={col.hex} />
                  <rect
                    x="415"
                    y={y - 9}
                    width="105"
                    height="18"
                    rx="4"
                    fill={col.hex}
                    opacity="0.22"
                    stroke={col.hex}
                  />
                  <circle cx="427" cy={y} r="5" fill={col.hex} />
                  <text x="439" y={y + 4} fontSize="10" fill="currentColor">
                    Out #{strand} ({col.name})
                  </text>
                </g>
              );
            })}
            {data.splices.map((sp, idx) => {
              const y1 = 38 + (sp.inStrand - 1) * rowH;
              const y2 = 38 + (sp.outStrand - 1) * rowH;
              const isSelected = idx === selectedIdx;
              const stroke = sp.lossDb > 0.15 ? "#f59e0b" : sp.spliceType === "mechanical" ? "#a855f7" : "#22c55e";
              return (
                <g key={`link-${idx}`} style={{ cursor: "pointer" }} onClick={() => setSelectedIdx(idx)}>
                  <path
                    d={`M 125 ${y1} C 235 ${y1}, 305 ${y2}, 415 ${y2}`}
                    fill="none"
                    stroke={stroke}
                    strokeWidth={isSelected ? 3.2 : 1.8}
                    strokeDasharray={sp.spliceType === "mechanical" ? "5 3" : undefined}
                    opacity={isSelected ? 1 : 0.72}
                  />
                  <rect
                    x="246"
                    y={(y1 + y2) / 2 - 9}
                    width="48"
                    height="18"
                    rx="9"
                    fill={isSelected ? stroke : "var(--vscode-editor-background, #1e1e1e)"}
                    stroke={stroke}
                  />
                  <text
                    x="270"
                    y={(y1 + y2) / 2 + 3.5}
                    textAnchor="middle"
                    fontSize="9.5"
                    fontWeight="600"
                    fill={isSelected ? "#0b1120" : "currentColor"}
                  >
                    {sp.lossDb.toFixed(2)} dB
                  </text>
                </g>
              );
            })}
          </svg>
        </div>

        <div style={cardStyle}>
          <div style={cardHeaderStyle}>Splice Loss Matrix</div>
          <table style={tableStyle}>
            <thead>
              <tr>
                <th style={thStyle}>In → Out</th>
                <th style={thStyle}>Type</th>
                <th style={thStyle}>Tray</th>
                <th style={thStyle}>Loss (dB)</th>
                <th style={thStyle}>Status</th>
              </tr>
            </thead>
            <tbody>
              {data.splices.map((sp, idx) => {
                const warn = sp.lossDb > 0.15;
                return (
                  <tr
                    key={`${sp.inStrand}-${sp.outStrand}-${idx}`}
                    onClick={() => setSelectedIdx(idx)}
                    style={{
                      cursor: "pointer",
                      background:
                        idx === selectedIdx
                          ? "var(--vscode-list-activeSelectionBackground, rgba(56,139,253,0.18))"
                          : "transparent",
                    }}
                  >
                    <td style={tdStyle}>
                      #{sp.inStrand} → #{sp.outStrand}
                    </td>
                    <td style={tdStyle}>{sp.spliceType}</td>
                    <td style={tdStyle}>T{sp.trayNumber}</td>
                    <td style={tdStyle}>{sp.lossDb.toFixed(2)}</td>
                    <td style={{ ...tdStyle, color: warn ? "#f59e0b" : "#22c55e", fontWeight: 600 }}>
                      {warn ? "Review" : "Pass"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {selected && (
            <div
              style={{
                padding: "10px 12px",
                borderTop: "1px solid var(--vscode-panel-border, #333)",
                fontSize: "12px",
              }}
            >
              <strong>Selected Splice:</strong> Strand #{selected.inStrand} ({getStrandColor(selected.inStrand).name}) →
              Strand #{selected.outStrand} ({getStrandColor(selected.outStrand).name}) · {selected.lossDb.toFixed(2)} dB
              {selected.operator ? ` · Tech: ${selected.operator}` : ""}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

const OtdrTraceView: React.FC<{ data: OtdrData }> = ({ data }) => {
  const [selectedEventIdx, setSelectedEventIdx] = useState<number>(0);
  const points = data.dataPoints.length > 0 ? data.dataPoints : buildOtdrCurve(data.events, data.totalLengthKm);
  const maxKm = Math.max(1, data.totalLengthKm, ...points.map((p) => p.distanceKm));
  const minP = Math.min(-10, ...points.map((p) => p.powerDb)) - 1;
  const maxP = Math.max(2, ...points.map((p) => p.powerDb)) + 1;

  const W = 680;
  const H = 260;
  const padL = 52;
  const padR = 20;
  const padT = 20;
  const padB = 34;
  const toX = (km: number) => padL + (km / maxKm) * (W - padL - padR);
  const toY = (db: number) => padT + ((maxP - db) / Math.max(1, maxP - minP)) * (H - padT - padB);

  const polyline = points.map((p) => `${toX(p.distanceKm).toFixed(1)},${toY(p.powerDb).toFixed(1)}`).join(" ");

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: "8px" }}>
        <StatBox label="Wavelength" value={`${data.wavelengthNm} nm`} />
        <StatBox label="Pulse Width" value={`${data.pulseWidthNs} ns`} />
        <StatBox label="Span Length" value={`${data.totalLengthKm.toFixed(2)} km`} />
        <StatBox label="Total Link Loss" value={`${data.totalLossDb.toFixed(2)} dB`} />
      </div>

      <div style={cardStyle}>
        <div style={cardHeaderStyle}>OTDR Distance vs. Backscatter Loss (dB)</div>
        <svg viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", height: "auto", display: "block" }}>
          {[0, 0.25, 0.5, 0.75, 1].map((frac) => {
            const y = padT + frac * (H - padT - padB);
            const val = maxP - frac * (maxP - minP);
            return (
              <g key={`yg-${frac}`}>
                <line x1={padL} y1={y} x2={W - padR} y2={y} stroke="currentColor" opacity="0.12" />
                <text x={padL - 8} y={y + 4} textAnchor="end" fontSize="10" fill="currentColor" opacity="0.75">
                  {val.toFixed(1)}
                </text>
              </g>
            );
          })}
          {[0, 0.25, 0.5, 0.75, 1].map((frac) => {
            const x = padL + frac * (W - padL - padR);
            const km = frac * maxKm;
            return (
              <g key={`xg-${frac}`}>
                <line x1={x} y1={padT} x2={x} y2={H - padB} stroke="currentColor" opacity="0.12" />
                <text x={x} y={H - 12} textAnchor="middle" fontSize="10" fill="currentColor" opacity="0.75">
                  {km.toFixed(1)} km
                </text>
              </g>
            );
          })}
          <polyline fill="none" stroke="#38bdf8" strokeWidth="2.2" points={polyline} />
          {data.events.map((ev, idx) => {
            const km = ev.distanceMeters / 1000;
            const x = toX(km);
            const nearest = points.reduce(
              (best, p) => (Math.abs(p.distanceKm - km) < Math.abs(best.distanceKm - km) ? p : best),
              points[0]!,
            );
            const y = toY(nearest.powerDb);
            const isSel = idx === selectedEventIdx;
            const color = ev.isEnd ? "#ef4444" : ev.reflectanceDb > -50 ? "#f59e0b" : "#22c55e";
            return (
              <g key={`ev-${ev.eventNumber}`} style={{ cursor: "pointer" }} onClick={() => setSelectedEventIdx(idx)}>
                <line
                  x1={x}
                  y1={padT}
                  x2={x}
                  y2={H - padB}
                  stroke={color}
                  strokeDasharray="3 3"
                  opacity={isSel ? 0.9 : 0.35}
                />
                <circle cx={x} cy={y} r={isSel ? 6 : 4.5} fill={color} stroke="#0f172a" strokeWidth="1.5" />
                <text x={x} y={padT + 12} textAnchor="middle" fontSize="9.5" fontWeight="700" fill={color}>
                  E{ev.eventNumber}
                </text>
              </g>
            );
          })}
        </svg>
      </div>

      <div style={cardStyle}>
        <div style={cardHeaderStyle}>Detected Fiber Events</div>
        <table style={tableStyle}>
          <thead>
            <tr>
              <th style={thStyle}>#</th>
              <th style={thStyle}>Type</th>
              <th style={thStyle}>Distance</th>
              <th style={thStyle}>Loss (dB)</th>
              <th style={thStyle}>Reflectance (dB)</th>
              <th style={thStyle}>Slope (dB/km)</th>
            </tr>
          </thead>
          <tbody>
            {data.events.map((ev, idx) => (
              <tr
                key={ev.eventNumber}
                onClick={() => setSelectedEventIdx(idx)}
                style={{
                  cursor: "pointer",
                  background:
                    idx === selectedEventIdx
                      ? "var(--vscode-list-activeSelectionBackground, rgba(56,139,253,0.18))"
                      : "transparent",
                }}
              >
                <td style={tdStyle}>E{ev.eventNumber}</td>
                <td style={tdStyle}>{ev.eventType}</td>
                <td style={tdStyle}>{(ev.distanceMeters / 1000).toFixed(3)} km</td>
                <td style={tdStyle}>{ev.spliceLossDb.toFixed(2)}</td>
                <td style={tdStyle}>{ev.reflectanceDb.toFixed(1)}</td>
                <td style={tdStyle}>{ev.slopeDbPerKm.toFixed(2)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};

const MicrowaveProfileView: React.FC<{ data: MicrowaveData }> = ({ data }) => {
  const D = Math.max(0.5, data.pathLengthKm);
  const txTip = data.txGroundElevationMeters + data.txTowerHeightMeters;
  const rxTip = data.rxGroundElevationMeters + data.rxTowerHeightMeters;

  const samples = useMemo(() => {
    const out: Array<{
      dKm: number;
      ground: number;
      obstacleTop: number;
      los: number;
      f1Upper: number;
      f1Lower: number;
      f60Lower: number;
      earthBulge: number;
    }> = [];
    const n = 48;
    const sorted = [...data.obstacles].sort((a, b) => a.distanceKm - b.distanceKm);
    const interpGround = (d: number) => {
      if (sorted.length === 0) return data.txGroundElevationMeters;
      if (d <= sorted[0]!.distanceKm) return sorted[0]!.groundElevationMeters;
      if (d >= sorted[sorted.length - 1]!.distanceKm) return sorted[sorted.length - 1]!.groundElevationMeters;
      for (let i = 0; i < sorted.length - 1; i++) {
        const a = sorted[i]!;
        const b = sorted[i + 1]!;
        if (d >= a.distanceKm && d <= b.distanceKm) {
          const t = (d - a.distanceKm) / Math.max(1e-6, b.distanceKm - a.distanceKm);
          return a.groundElevationMeters + t * (b.groundElevationMeters - a.groundElevationMeters);
        }
      }
      return data.txGroundElevationMeters;
    };

    for (let i = 0; i <= n; i++) {
      const d1 = (i / n) * D;
      const d2 = D - d1;
      const earthBulge = (d1 * d2) / (12.74 * Math.max(0.5, data.kFactor));
      const baseGround = interpGround(d1);
      const ground = baseGround + earthBulge;
      const los = txTip + (d1 / D) * (rxTip - txTip);
      const f1 = 17.32 * Math.sqrt((d1 * d2) / (Math.max(0.1, data.frequencyGhz) * D));
      out.push({
        dKm: d1,
        ground,
        obstacleTop: ground,
        los,
        f1Upper: los + f1,
        f1Lower: los - f1,
        f60Lower: los - 0.6 * f1,
        earthBulge,
      });
    }
    return out;
  }, [D, data.frequencyGhz, data.kFactor, data.obstacles, data.txGroundElevationMeters, rxTip, txTip]);

  const obstacleClearances = useMemo(() => {
    return data.obstacles.map((ob) => {
      const d1 = ob.distanceKm;
      const d2 = Math.max(0, D - d1);
      const earthBulge = (d1 * d2) / (12.74 * Math.max(0.5, data.kFactor));
      const totalObH = ob.groundElevationMeters + ob.obstacleHeightMeters + earthBulge;
      const los = txTip + (d1 / D) * (rxTip - txTip);
      const f1 = 17.32 * Math.sqrt((d1 * d2) / (Math.max(0.1, data.frequencyGhz) * D));
      const clearanceMeters = los - totalObH;
      const clearancePct = f1 > 0.01 ? (clearanceMeters / f1) * 100 : 100;
      return { ...ob, totalObH, los, f1, clearanceMeters, clearancePct };
    });
  }, [D, data.frequencyGhz, data.kFactor, data.obstacles, rxTip, txTip]);

  const minClearancePct = Math.min(...obstacleClearances.map((o) => o.clearancePct));
  const allVals = [
    ...samples.flatMap((s) => [s.ground, s.f1Upper, s.f1Lower]),
    ...obstacleClearances.map((o) => o.totalObH),
  ];
  const minElev = Math.min(...allVals) - 10;
  const maxElev = Math.max(...allVals) + 12;

  const W = 680;
  const H = 260;
  const padL = 50;
  const padR = 24;
  const padT = 20;
  const padB = 32;
  const toX = (d: number) => padL + (d / D) * (W - padL - padR);
  const toY = (m: number) => padT + ((maxElev - m) / Math.max(1, maxElev - minElev)) * (H - padT - padB);

  const terrainPolygon = [
    `${toX(0)},${H - padB}`,
    ...samples.map((s) => `${toX(s.dKm).toFixed(1)},${toY(s.ground).toFixed(1)}`),
    `${toX(D)},${H - padB}`,
  ].join(" ");

  const f1Path = [
    ...samples.map((s, idx) => `${idx === 0 ? "M" : "L"} ${toX(s.dKm).toFixed(1)} ${toY(s.f1Upper).toFixed(1)}`),
    ...[...samples].reverse().map((s) => `L ${toX(s.dKm).toFixed(1)} ${toY(s.f1Lower).toFixed(1)}`),
    "Z",
  ].join(" ");

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: "8px" }}>
        <StatBox label="Frequency / Hop" value={`${data.frequencyGhz} GHz · ${D} km`} />
        <StatBox label="Fade Margin" value={`${data.fadeMarginDb.toFixed(1)} dB`} />
        <StatBox label="Availability" value={`${data.annualAvailabilityPercent.toFixed(3)}%`} />
        <StatBox
          label="Min F1 Clearance"
          value={`${minClearancePct.toFixed(0)}%`}
          highlight={minClearancePct < 60 ? "warn" : "ok"}
        />
      </div>

      <div style={cardStyle}>
        <div style={cardHeaderStyle}>Terrain + 1st Fresnel Zone Clearance Profile (k = {data.kFactor})</div>
        <svg viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", height: "auto", display: "block" }}>
          <path d={f1Path} fill="#38bdf8" fillOpacity="0.16" stroke="#38bdf8" strokeDasharray="4 3" strokeWidth="1" />
          <polyline
            fill="none"
            stroke="#f59e0b"
            strokeWidth="1.3"
            strokeDasharray="3 3"
            points={samples.map((s) => `${toX(s.dKm).toFixed(1)},${toY(s.f60Lower).toFixed(1)}`).join(" ")}
          />
          <line x1={toX(0)} y1={toY(txTip)} x2={toX(D)} y2={toY(rxTip)} stroke="#22c55e" strokeWidth="2" />
          <polygon points={terrainPolygon} fill="#64748b" fillOpacity="0.35" stroke="#94a3b8" strokeWidth="1.5" />

          <line
            x1={toX(0)}
            y1={toY(data.txGroundElevationMeters)}
            x2={toX(0)}
            y2={toY(txTip)}
            stroke="#e2e8f0"
            strokeWidth="3"
          />
          <line
            x1={toX(D)}
            y1={toY(data.rxGroundElevationMeters)}
            x2={toX(D)}
            y2={toY(rxTip)}
            stroke="#e2e8f0"
            strokeWidth="3"
          />

          {obstacleClearances.map((ob, idx) => {
            if (ob.obstacleHeightMeters <= 0) return null;
            const x = toX(ob.distanceKm);
            const yBase = toY(ob.totalObH - ob.obstacleHeightMeters);
            const yTop = toY(ob.totalObH);
            const bad = ob.clearancePct < 60;
            return (
              <g key={`ob-${idx}`}>
                <line x1={x} y1={yBase} x2={x} y2={yTop} stroke={bad ? "#ef4444" : "#f97316"} strokeWidth="4" />
                <text x={x} y={yTop - 5} textAnchor="middle" fontSize="9.5" fill="currentColor">
                  {ob.name}
                </text>
              </g>
            );
          })}
          <text x={toX(0) + 4} y={toY(txTip) - 6} fontSize="10" fontWeight="600" fill="currentColor">
            {data.txSiteName}
          </text>
          <text x={toX(D) - 4} y={toY(rxTip) - 6} textAnchor="end" fontSize="10" fontWeight="600" fill="currentColor">
            {data.rxSiteName}
          </text>
        </svg>
      </div>

      <div style={cardStyle}>
        <div style={cardHeaderStyle}>Path Obstacles & Fresnel Clearance</div>
        <table style={tableStyle}>
          <thead>
            <tr>
              <th style={thStyle}>Obstacle</th>
              <th style={thStyle}>Dist (km)</th>
              <th style={thStyle}>Ground + Obj (m)</th>
              <th style={thStyle}>F1 Radius (m)</th>
              <th style={thStyle}>Clearance</th>
            </tr>
          </thead>
          <tbody>
            {obstacleClearances.map((ob, idx) => (
              <tr key={`${ob.name}-${idx}`}>
                <td style={tdStyle}>{ob.name}</td>
                <td style={tdStyle}>{ob.distanceKm.toFixed(1)}</td>
                <td style={tdStyle}>{(ob.groundElevationMeters + ob.obstacleHeightMeters).toFixed(1)}</td>
                <td style={tdStyle}>{ob.f1.toFixed(1)}</td>
                <td style={{ ...tdStyle, color: ob.clearancePct < 60 ? "#f59e0b" : "#22c55e", fontWeight: 600 }}>
                  {ob.clearanceMeters.toFixed(1)} m ({ob.clearancePct.toFixed(0)}% F1)
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};

const MpeExclusionView: React.FC<{ data: MpeData }> = ({ data }) => {
  const [selectedId, setSelectedId] = useState<string>(data.emitters[0]?.id ?? "");
  const maxExtent = Math.max(
    12,
    ...data.emitters.map((e) => Math.max(Math.abs(e.x), Math.abs(e.y)) + e.exclusionGenPopMeters + 2),
  );
  const W = 520;
  const H = 310;
  const cx = W / 2;
  const cy = H / 2;
  const scale = (Math.min(W, H) / 2 - 22) / maxExtent;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: "8px" }}>
        <StatBox label="Site" value={`${data.siteName} (${data.siteType})`} />
        <StatBox
          label="General Pop TER"
          value={`${data.maxTerGeneralPop.toFixed(1)}%`}
          highlight={data.maxTerGeneralPop > 100 ? "warn" : "ok"}
        />
        <StatBox label="Occupational TER" value={`${data.maxTerOccupational.toFixed(1)}%`} />
        <StatBox label="Required Signage" value={data.requiredSignage} />
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "1.1fr 1fr", gap: "12px", alignItems: "start" }}>
        <div style={cardStyle}>
          <div style={cardHeaderStyle}>Top-Down RF Power Density & MPE Exclusion Contours</div>
          <svg viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", height: "auto", display: "block" }}>
            <circle
              cx={cx}
              cy={cy}
              r={10 * scale}
              fill="none"
              stroke="currentColor"
              opacity="0.14"
              strokeDasharray="3 3"
            />
            <circle
              cx={cx}
              cy={cy}
              r={20 * scale}
              fill="none"
              stroke="currentColor"
              opacity="0.1"
              strokeDasharray="3 3"
            />
            <line x1="20" y1={cy} x2={W - 20} y2={cy} stroke="currentColor" opacity="0.15" />
            <line x1={cx} y1="16" x2={cx} y2={H - 16} stroke="currentColor" opacity="0.15" />

            {data.emitters.map((em) => {
              const ex = cx + em.x * scale;
              const ey = cy - em.y * scale;
              const rGen = em.exclusionGenPopMeters * scale;
              const rOcc = em.exclusionOccMeters * scale;
              const isSel = em.id === selectedId;
              const azRad = ((em.azimuthDeg - 90) * Math.PI) / 180;
              const spread = (32 * Math.PI) / 180;
              const bx1 = ex + Math.cos(azRad - spread) * rGen;
              const by1 = ey + Math.sin(azRad - spread) * rGen;
              const bx2 = ex + Math.cos(azRad + spread) * rGen;
              const by2 = ey + Math.sin(azRad + spread) * rGen;
              return (
                <g key={em.id} style={{ cursor: "pointer" }} onClick={() => setSelectedId(em.id)}>
                  <circle
                    cx={ex}
                    cy={ey}
                    r={rGen}
                    fill="#ef4444"
                    fillOpacity={isSel ? 0.16 : 0.08}
                    stroke="#ef4444"
                    strokeDasharray="4 3"
                    strokeWidth={isSel ? 1.8 : 1}
                  />
                  <circle
                    cx={ex}
                    cy={ey}
                    r={rOcc}
                    fill="#f59e0b"
                    fillOpacity={isSel ? 0.28 : 0.16}
                    stroke="#f59e0b"
                    strokeWidth={isSel ? 1.8 : 1}
                  />
                  <path
                    d={`M ${ex} ${ey} L ${bx1} ${by1} A ${rGen} ${rGen} 0 0 1 ${bx2} ${by2} Z`}
                    fill="#38bdf8"
                    fillOpacity="0.18"
                    stroke="#38bdf8"
                    strokeWidth="1"
                  />
                  <circle cx={ex} cy={ey} r="4.5" fill="#38bdf8" stroke="#0f172a" />
                </g>
              );
            })}
          </svg>
          <div style={{ display: "flex", gap: "14px", padding: "8px 12px", fontSize: "11px", opacity: 0.85 }}>
            <span>● Red Dashed: General Public Exclusion</span>
            <span>● Amber: Occupational Exclusion</span>
            <span>● Blue Wedge: Main Boresight</span>
          </div>
        </div>

        <div style={cardStyle}>
          <div style={cardHeaderStyle}>Emitter Inventory & Exclusion Distances</div>
          <table style={tableStyle}>
            <thead>
              <tr>
                <th style={thStyle}>Emitter</th>
                <th style={thStyle}>Freq / Pwr</th>
                <th style={thStyle}>Gen Pop (m)</th>
                <th style={thStyle}>Occ (m)</th>
              </tr>
            </thead>
            <tbody>
              {data.emitters.map((em) => (
                <tr
                  key={em.id}
                  onClick={() => setSelectedId(em.id)}
                  style={{
                    cursor: "pointer",
                    background:
                      em.id === selectedId
                        ? "var(--vscode-list-activeSelectionBackground, rgba(56,139,253,0.18))"
                        : "transparent",
                  }}
                >
                  <td style={tdStyle}>{em.name}</td>
                  <td style={tdStyle}>
                    {em.frequencyMhz} MHz / {em.powerWatts} W
                  </td>
                  <td style={{ ...tdStyle, color: "#ef4444", fontWeight: 600 }}>
                    {em.exclusionGenPopMeters.toFixed(1)} m
                  </td>
                  <td style={{ ...tdStyle, color: "#f59e0b", fontWeight: 600 }}>
                    {em.exclusionOccMeters.toFixed(1)} m
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};

const AasPackageInspectorView: React.FC<{ data: AasData }> = ({ data }) => {
  const [selectedNodeId, setSelectedNodeId] = useState<string>(data.submodels[0]?.id ?? "");
  const [query, setQuery] = useState("");

  const allNodes = useMemo(() => {
    const map = new Map<string, AasNodeItem>();
    const walk = (nodes: AasNodeItem[]) => {
      for (const n of nodes) {
        map.set(n.id, n);
        if (n.children) walk(n.children);
      }
    };
    walk(data.submodels);
    return map;
  }, [data.submodels]);

  const selectedNode = allNodes.get(selectedNodeId) ?? data.submodels[0];
  const lowerQuery = query.trim().toLowerCase();

  const renderTree = (nodes: AasNodeItem[], depth: number): React.ReactNode =>
    nodes.map((node) => {
      const childMatches =
        !lowerQuery ||
        node.label.toLowerCase().includes(lowerQuery) ||
        (node.value ?? "").toLowerCase().includes(lowerQuery) ||
        (node.children ?? []).some((c) => c.label.toLowerCase().includes(lowerQuery));
      if (!childMatches) return null;
      const isSelected = node.id === selectedNode?.id;
      return (
        <div key={node.id}>
          <div
            onClick={() => setSelectedNodeId(node.id)}
            style={{
              padding: "5px 8px",
              paddingLeft: `${8 + depth * 14}px`,
              cursor: "pointer",
              borderRadius: "4px",
              fontSize: "12px",
              display: "flex",
              justifyContent: "space-between",
              gap: "8px",
              background: isSelected
                ? "var(--vscode-list-activeSelectionBackground, rgba(56,139,253,0.22))"
                : "transparent",
            }}
          >
            <span style={{ fontWeight: depth === 0 ? 600 : 400 }}>{node.label}</span>
            <span style={{ opacity: 0.65, fontSize: "11px" }}>{node.modelType}</span>
          </div>
          {node.children ? renderTree(node.children, depth + 1) : null}
        </div>
      );
    });

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: "8px" }}>
        <StatBox label="AAS Package" value={data.packageName} />
        <StatBox label="Version / Kind" value={`${data.version} · ${data.assetKind}`} />
        <StatBox label="Global Asset ID" value={data.globalAssetId} />
        <StatBox label="Submodels" value={`${data.submodels.length}`} />
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1.25fr", gap: "12px", alignItems: "start" }}>
        <div style={cardStyle}>
          <div style={cardHeaderStyle}>Submodel Tree</div>
          <div style={{ padding: "8px" }}>
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter submodels & properties..."
              style={inputStyle}
            />
            <div style={{ marginTop: "8px", display: "flex", flexDirection: "column", gap: "2px" }}>
              {renderTree(data.submodels, 0)}
            </div>
          </div>
        </div>

        <div style={cardStyle}>
          <div style={cardHeaderStyle}>SubmodelElement Inspector</div>
          {selectedNode ? (
            <div style={{ padding: "12px", display: "flex", flexDirection: "column", gap: "8px", fontSize: "12px" }}>
              <div>
                <strong>idShort:</strong> {selectedNode.label}
              </div>
              <div>
                <strong>modelType:</strong> {selectedNode.modelType}
              </div>
              {selectedNode.valueType ? (
                <div>
                  <strong>valueType:</strong> {selectedNode.valueType}
                </div>
              ) : null}
              {selectedNode.value !== undefined ? (
                <div>
                  <strong>value:</strong> <code>{selectedNode.value}</code>
                </div>
              ) : null}
              {selectedNode.semanticId ? (
                <div>
                  <strong>semanticId:</strong> <code style={{ wordBreak: "break-all" }}>{selectedNode.semanticId}</code>
                </div>
              ) : null}
              {selectedNode.children && selectedNode.children.length > 0 ? (
                <div style={{ marginTop: "6px" }}>
                  <strong>Child Elements ({selectedNode.children.length}):</strong>
                  <table style={{ ...tableStyle, marginTop: "6px" }}>
                    <thead>
                      <tr>
                        <th style={thStyle}>Property</th>
                        <th style={thStyle}>Type</th>
                        <th style={thStyle}>Value</th>
                      </tr>
                    </thead>
                    <tbody>
                      {selectedNode.children.map((ch) => (
                        <tr key={ch.id} onClick={() => setSelectedNodeId(ch.id)} style={{ cursor: "pointer" }}>
                          <td style={tdStyle}>{ch.label}</td>
                          <td style={tdStyle}>{ch.valueType ?? ch.modelType}</td>
                          <td style={tdStyle}>{ch.value ?? `${ch.children?.length ?? 0} items`}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : null}
            </div>
          ) : (
            <div style={{ padding: "12px", opacity: 0.7 }}>Select a submodel element from the tree.</div>
          )}
        </div>
      </div>
    </div>
  );
};

const StatBox: React.FC<{ label: string; value: string; highlight?: "ok" | "warn" }> = ({
  label,
  value,
  highlight,
}) => (
  <div
    style={{
      padding: "8px 10px",
      borderRadius: "6px",
      border: "1px solid var(--vscode-panel-border, #30363d)",
      background: "var(--vscode-sideBar-background, rgba(127,127,127,0.08))",
      minWidth: 0,
    }}
  >
    <div style={{ fontSize: "11px", opacity: 0.72, marginBottom: "2px" }}>{label}</div>
    <div
      style={{
        fontSize: "13px",
        fontWeight: 600,
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
        color: highlight === "warn" ? "#f59e0b" : highlight === "ok" ? "#22c55e" : "inherit",
      }}
      title={value}
    >
      {value}
    </div>
  </div>
);

const cardStyle: React.CSSProperties = {
  borderRadius: "6px",
  border: "1px solid var(--vscode-panel-border, #30363d)",
  background: "var(--vscode-editor-background, transparent)",
  overflow: "hidden",
};

const cardHeaderStyle: React.CSSProperties = {
  padding: "8px 12px",
  fontSize: "12px",
  fontWeight: 600,
  borderBottom: "1px solid var(--vscode-panel-border, #30363d)",
  background: "var(--vscode-sideBarSectionHeader-background, rgba(127,127,127,0.08))",
};

const tableStyle: React.CSSProperties = {
  width: "100%",
  borderCollapse: "collapse",
  fontSize: "12px",
};

const thStyle: React.CSSProperties = {
  textAlign: "left",
  padding: "6px 10px",
  borderBottom: "1px solid var(--vscode-panel-border, #30363d)",
  fontSize: "11px",
  opacity: 0.78,
};

const tdStyle: React.CSSProperties = {
  padding: "6px 10px",
  borderBottom: "1px solid var(--vscode-panel-border, rgba(127,127,127,0.18))",
};

const inputStyle: React.CSSProperties = {
  width: "100%",
  boxSizing: "border-box",
  padding: "5px 8px",
  fontSize: "12px",
  borderRadius: "4px",
  border: "1px solid var(--vscode-input-border, #3c3c3c)",
  background: "var(--vscode-input-background, #1e1e1e)",
  color: "var(--vscode-input-foreground, inherit)",
};

const TABS: Array<{ id: TelecomViewMode; label: string }> = [
  { id: "fiber", label: "Fiber Splice Matrix" },
  { id: "otdr", label: "OTDR Trace" },
  { id: "mw", label: "Microwave Profile" },
  { id: "mpe", label: "MPE Exclusion Zone" },
  { id: "aas", label: "AAS Package Inspector" },
];

const TelecomAasWebviewInner: React.FC = () => {
  const { theme } = useEditorTheme();
  const actions = useVsCodeHostActions();

  const [docState, setDocState] = useState<DocSyncPayload>({
    documentUri: "",
    activeFileName: "",
    dialect: "",
    code: "",
  });
  const [activeTab, setActiveTab] = useState<TelecomViewMode>("fiber");

  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      const msg = ev.data as { type?: string; data?: DocSyncPayload } | undefined;
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "syncDocument" && msg.data) {
        setDocState(msg.data);
        const parsed = tryParseJson(msg.data.code);
        setActiveTab(detectInitialTab(msg.data.activeFileName, msg.data.dialect, msg.data.code, parsed));
      }
    };
    window.addEventListener("message", onMessage);
    vscodeApi.postMessage({ type: "ready" });
    return () => window.removeEventListener("message", onMessage);
  }, []);

  const parsedJson = useMemo(() => tryParseJson(docState.code), [docState.code]);
  const fiber = useMemo(() => parseFiberData(parsedJson, docState.code), [parsedJson, docState.code]);
  const otdr = useMemo(() => parseOtdrData(parsedJson), [parsedJson]);
  const mw = useMemo(() => parseMicrowaveData(parsedJson), [parsedJson]);
  const mpe = useMemo(() => parseMpeData(parsedJson), [parsedJson]);
  const aas = useMemo(() => parseAasData(parsedJson), [parsedJson]);

  const currentIsSample =
    activeTab === "fiber"
      ? fiber.isSample
      : activeTab === "otdr"
        ? otdr.isSample
        : activeTab === "mw"
          ? mw.isSample
          : activeTab === "mpe"
            ? mpe.isSample
            : aas.isSample;

  const getActivePayload = useCallback(() => {
    switch (activeTab) {
      case "fiber":
        return fiber.data;
      case "otdr":
        return otdr.data;
      case "mw":
        return mw.data;
      case "mpe":
        return mpe.data;
      case "aas":
        return aas.data;
    }
  }, [activeTab, fiber.data, otdr.data, mw.data, mpe.data, aas.data]);

  const handleLoadSample = useCallback(() => {
    actions.applyEdit(JSON.stringify(getActivePayload(), null, 2));
  }, [actions, getActivePayload]);

  const handleExportJson = useCallback(() => {
    actions.exportFile(`${activeTab}-artifact.json`, JSON.stringify(getActivePayload(), null, 2), {
      encoding: "utf8",
      mimeType: "application/json",
    });
  }, [actions, activeTab, getActivePayload]);

  return (
    <div
      data-theme={theme}
      style={{
        minHeight: "100vh",
        padding: "14px",
        boxSizing: "border-box",
        fontFamily: "var(--vscode-font-family, system-ui, sans-serif)",
        color: "var(--vscode-foreground)",
        background: "var(--vscode-editor-background)",
        display: "flex",
        flexDirection: "column",
        gap: "12px",
      }}
    >
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "8px",
          paddingBottom: "8px",
          borderBottom: "1px solid var(--vscode-panel-border, #30363d)",
        }}
      >
        <div>
          <div style={{ fontSize: "14px", fontWeight: 700 }}>Telecom &amp; AAS Artifact Studio</div>
          <div style={{ fontSize: "11px", opacity: 0.72 }}>
            {docState.activeFileName || "No active file"} ·{" "}
            <span style={{ color: currentIsSample ? "#f59e0b" : "#22c55e", fontWeight: 600 }}>
              {currentIsSample ? "Built-in Sample Payload" : "Live Document Payload"}
            </span>
          </div>
        </div>
        <div style={{ display: "flex", gap: "6px" }}>
          <button
            type="button"
            onClick={handleLoadSample}
            style={{
              padding: "4px 10px",
              fontSize: "12px",
              cursor: "pointer",
              borderRadius: "4px",
              border: "1px solid var(--vscode-button-border, transparent)",
              background: "var(--vscode-button-secondaryBackground, #333)",
              color: "var(--vscode-button-secondaryForeground, #fff)",
            }}
          >
            Write Sample to Editor
          </button>
          <button
            type="button"
            onClick={handleExportJson}
            style={{
              padding: "4px 10px",
              fontSize: "12px",
              cursor: "pointer",
              borderRadius: "4px",
              border: "none",
              background: "var(--vscode-button-background, #0e639c)",
              color: "var(--vscode-button-foreground, #fff)",
            }}
          >
            Export JSON
          </button>
        </div>
      </div>

      <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
        {TABS.map((tab) => {
          const active = tab.id === activeTab;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              style={{
                padding: "6px 12px",
                fontSize: "12px",
                fontWeight: active ? 600 : 400,
                cursor: "pointer",
                borderRadius: "5px",
                border: active
                  ? "1px solid var(--vscode-focusBorder, #38bdf8)"
                  : "1px solid var(--vscode-panel-border, #30363d)",
                background: active
                  ? "var(--vscode-button-background, #0e639c)"
                  : "var(--vscode-sideBar-background, transparent)",
                color: active ? "var(--vscode-button-foreground, #fff)" : "var(--vscode-foreground)",
              }}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {activeTab === "fiber" && <FiberSpliceMatrixView data={fiber.data} />}
      {activeTab === "otdr" && <OtdrTraceView data={otdr.data} />}
      {activeTab === "mw" && <MicrowaveProfileView data={mw.data} />}
      {activeTab === "mpe" && <MpeExclusionView data={mpe.data} />}
      {activeTab === "aas" && <AasPackageInspectorView data={aas.data} />}
    </div>
  );
};

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <VsCodeEditorHostProvider vscodeApi={vscodeApi}>
      <TelecomAasWebviewInner />
    </VsCodeEditorHostProvider>,
  );
}
