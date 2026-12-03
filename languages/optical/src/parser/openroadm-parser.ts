// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Parser for OpenROADM MSA network topology and TIP GNPy JSON files.
 */

import type {
  ModulationFormat,
  OpticalAmplifier,
  OpticalChannel,
  OpticalDegree,
  OpticalNode,
  OpticalNodeType,
  OpticalSpan,
  OpticalSrg,
  OpticalTopology,
} from "../types.js";
import { parseOpticalJsonValue } from "./wasm-loader.js";

export function createEmptyOpticalTopology(name = "OpticalNetwork"): OpticalTopology {
  const nodes = new Map<string, OpticalNode>();
  const spans = new Map<string, OpticalSpan>();
  const channels = new Map<string, OpticalChannel>();

  return {
    name,
    nodes,
    spans,
    channels,
    addNode(node: OpticalNode): void {
      nodes.set(node.id, node);
    },
    addSpan(span: OpticalSpan): void {
      spans.set(span.id, span);
    },
    addChannel(channel: OpticalChannel): void {
      channels.set(channel.id, channel);
    },
    getNode(id: string): OpticalNode | undefined {
      return nodes.get(id);
    },
    getSpan(id: string): OpticalSpan | undefined {
      return spans.get(id);
    },
  };
}

function normalizeFiberType(raw: unknown): OpticalSpan["fiberType"] {
  const fiberTypeRaw = String(raw || "SSMF").toUpperCase();
  return (["SSMF", "NZDSF", "PSCF", "LEAF"].includes(fiberTypeRaw) ? fiberTypeRaw : "SSMF") as OpticalSpan["fiberType"];
}

function normalizeNodeType(raw: unknown): OpticalNodeType {
  const nodeTypeRaw = String(raw || "rdm").toLowerCase();
  if (nodeTypeRaw.includes("ila") || nodeTypeRaw.includes("amp") || nodeTypeRaw.includes("edfa")) return "ila";
  if (nodeTypeRaw.includes("term") || nodeTypeRaw.includes("xpdr") || nodeTypeRaw.includes("transceiver")) {
    return "terminal";
  }
  if (nodeTypeRaw.includes("fused")) return "fused";
  return "rdm";
}

function extractGnpyAmplifier(ampId: string, ampEl: Record<string, unknown>, fallbackGainDb: number): OpticalAmplifier {
  const op = (ampEl["operational"] || {}) as Record<string, unknown>;
  const ampParams = (ampEl["params"] || {}) as Record<string, unknown>;
  const typeRaw = String(ampEl["type"] || "").toLowerCase();
  const ampType: OpticalAmplifier["ampType"] = typeRaw.includes("raman")
    ? "raman"
    : typeRaw.includes("hybrid")
      ? "hybrid"
      : "edfa";
  return {
    id: ampId,
    ampType,
    gainDb: Number(op["gain_target"] ?? ampParams["gain_target"] ?? op["gain"] ?? fallbackGainDb),
    noiseFigureDb: Number(op["nf"] ?? ampParams["nf_max"] ?? ampParams["nf_min"] ?? 5.5),
    maxOutputPowerDbm: Number(op["p_max"] ?? ampParams["p_max"] ?? 21.0),
    tiltDb: op["tilt_target"] !== undefined ? Number(op["tilt_target"]) : undefined,
  };
}

export function parseOpenRoadmTopology(jsonContent: string | Record<string, unknown>): OpticalTopology {
  const data = typeof jsonContent === "string" ? parseOpticalJsonValue(jsonContent) : jsonContent;
  const topo = createEmptyOpticalTopology(
    String(data["network-name"] || data["network_name"] || data["name"] || "OpenRoadmNetwork"),
  );

  // Track GNPy Fiber/RamanFiber elements and Edfa elements so connections can wire spans
  const gnpyFibers = new Map<string, Record<string, unknown>>();
  const gnpyAmps = new Map<string, Record<string, unknown>>();

  // 1. Ingest Nodes (OpenROADM `nodes` and GNPy `elements`)
  const rawNodes = (data["nodes"] || data["elements"] || []) as Array<Record<string, unknown>>;
  for (const n of rawNodes) {
    const id = String(n["node-id"] || n["uid"] || n["id"] || "");
    if (!id) continue;

    const rawType = String(n["node-type"] || n["type"] || "rdm").toLowerCase();
    if (rawType === "fiber" || rawType === "ramanfiber") {
      gnpyFibers.set(id, n);
      continue;
    }
    if (rawType.includes("edfa") || rawType.includes("amp")) {
      gnpyAmps.set(id, n);
    }

    const nodeType = normalizeNodeType(rawType);

    const degrees: OpticalDegree[] = [];
    const rawDegrees = (n["degrees"] || []) as Array<Record<string, unknown>>;
    for (const d of rawDegrees) {
      degrees.push({
        degreeNumber: Number(d["degree-number"] || 1),
        maxWavelengths: Number(d["max-wavelengths"] || 96),
        circuitPackName: d["circuit-pack-name"] ? String(d["circuit-pack-name"]) : undefined,
      });
    }

    const srgs: OpticalSrg[] = [];
    const rawSrgs = (n["srgs"] || []) as Array<Record<string, unknown>>;
    for (const s of rawSrgs) {
      srgs.push({
        srgNumber: Number(s["srg-number"] || 1),
        maxAddDropWavelengths: Number(s["max-add-drop"] || 96),
        isColorless: s["colorless"] !== false,
        isDirectionless: s["directionless"] !== false,
        isContentionless: s["contentionless"] === true,
      });
    }

    const meta = (n["metadata"] || {}) as Record<string, unknown>;
    const location = (meta["location"] || {}) as Record<string, unknown>;
    const latRaw = n["latitude"] ?? location["latitude"];
    const lonRaw = n["longitude"] ?? location["longitude"];

    topo.addNode({
      id,
      name: String(n["name"] || location["city"] || id),
      nodeType,
      degrees,
      srgs,
      ports: [],
      latitude: latRaw !== undefined ? Number(latRaw) : undefined,
      longitude: lonRaw !== undefined ? Number(lonRaw) : undefined,
    });
  }

  // 2. Ingest Links / Spans (OpenROADM `links`/`spans` and GNPy `Fiber` + `connections`)
  const rawLinks = (data["links"] || data["spans"] || []) as Array<Record<string, unknown>>;
  for (const l of rawLinks) {
    const id = String(l["link-id"] || l["id"] || "");
    const fromNodeId = String(l["source-node"] || l["from"] || "");
    const toNodeId = String(l["dest-node"] || l["to"] || "");
    if (!id || !fromNodeId || !toNodeId) continue;

    const lengthKm = Number(l["length-km"] || l["length"] || 50.0);
    const fiberType = normalizeFiberType(l["fiber-type"]);
    const attenuationDbPerKm = Number(l["loss-coef"] || l["attenuation"] || 0.2);
    const dispersion = Number(l["dispersion"] || 16.7);
    const pmd = Number(l["pmd"] || 0.04);
    const gamma = Number(l["gamma"] || 1.3);

    const amplifiers: OpticalAmplifier[] = [];
    const rawAmps = (l["amplifiers"] || []) as Array<Record<string, unknown>>;
    for (const a of rawAmps) {
      amplifiers.push({
        id: String(a["id"] || `amp-${id}`),
        ampType: (a["type"] || "edfa") as "edfa",
        gainDb: Number(a["gain-db"] || a["gain"] || lengthKm * attenuationDbPerKm),
        noiseFigureDb: Number(a["noise-figure-db"] || a["nf"] || 5.5),
        maxOutputPowerDbm: Number(a["max-power-dbm"] || 21.0),
      });
    }

    topo.addSpan({
      id,
      fromNodeId,
      toNodeId,
      lengthKm,
      fiberType,
      attenuationDbPerKm,
      dispersionPsPerNmKm: dispersion,
      pmdPsPerSqrtKm: pmd,
      nonLinearCoeffPerWKm: gamma,
      amplifiers,
      conduitId: l["conduit-id"] ? String(l["conduit-id"]) : undefined,
      srlgIds: Array.isArray(l["srlg"]) ? (l["srlg"] as string[]) : undefined,
    });
  }

  // 2b. Ingest GNPy Fiber elements wired via `connections`
  const rawConnections = (data["connections"] || []) as Array<Record<string, unknown>>;
  if (gnpyFibers.size > 0 || (rawLinks.length === 0 && rawConnections.length > 0)) {
    const incomingFrom = new Map<string, string>();
    const outgoingTo = new Map<string, string>();
    for (const conn of rawConnections) {
      const from = String(conn["from_node"] || conn["from-node"] || conn["from"] || "");
      const to = String(conn["to_node"] || conn["to-node"] || conn["to"] || "");
      if (!from || !to) continue;
      if (!outgoingTo.has(from)) outgoingTo.set(from, to);
      if (!incomingFrom.has(to)) incomingFrom.set(to, from);
    }

    if (gnpyFibers.size > 0) {
      for (const [fiberId, f] of gnpyFibers) {
        const params = (f["params"] || {}) as Record<string, unknown>;
        const rawLen = Number(params["length"] ?? f["length-km"] ?? f["length"] ?? 50.0);
        const lenUnits = String(params["length_units"] || "km").toLowerCase();
        const lengthKm = lenUnits === "m" ? rawLen / 1000 : rawLen;
        const attenuationDbPerKm = Number(params["loss_coef"] ?? f["loss-coef"] ?? f["attenuation"] ?? 0.2);
        const dispersion = Number(params["dispersion"] ?? f["dispersion"] ?? 16.7);

        const rawPmd = params["pmd_coef"] ?? params["pmd"] ?? f["pmd"];
        let pmd = 0.04;
        if (rawPmd !== undefined) {
          const p = Number(rawPmd);
          // GNPy stores pmd_coef in SI (s/sqrt(m)); convert to ps/sqrt(km) when < 1e-6
          pmd = p > 0 && p < 1e-6 ? p * 1e12 * Math.sqrt(1000) : p;
        }

        const rawGamma = params["gamma"] ?? f["gamma"];
        let gamma = 1.3;
        if (rawGamma !== undefined) {
          const g = Number(rawGamma);
          // GNPy stores gamma in 1/(W*m); convert to 1/(W*km) when < 0.05
          gamma = g > 0 && g < 0.05 ? g * 1000 : g;
        }

        const fromNodeId = incomingFrom.get(fiberId) || "unknown";
        const toNodeId = outgoingTo.get(fiberId) || "unknown";
        const amplifiers: OpticalAmplifier[] = [];
        const downstreamAmp = gnpyAmps.get(toNodeId);
        if (downstreamAmp) {
          amplifiers.push(extractGnpyAmplifier(toNodeId, downstreamAmp, lengthKm * attenuationDbPerKm));
        }

        topo.addSpan({
          id: fiberId,
          fromNodeId,
          toNodeId,
          lengthKm,
          fiberType: normalizeFiberType(f["type_variety"] || f["fiber-type"]),
          attenuationDbPerKm,
          dispersionPsPerNmKm: dispersion,
          pmdPsPerSqrtKm: pmd,
          nonLinearCoeffPerWKm: gamma,
          amplifiers,
          conduitId: f["conduit-id"] ? String(f["conduit-id"]) : undefined,
          srlgIds: Array.isArray(f["srlg"]) ? (f["srlg"] as string[]) : undefined,
        });
      }
    } else {
      rawConnections.forEach((conn, idx) => {
        const from = String(conn["from_node"] || conn["from-node"] || conn["from"] || "");
        const to = String(conn["to_node"] || conn["to-node"] || conn["to"] || "");
        if (!from || !to) return;
        topo.addSpan({
          id: String(conn["id"] || `conn-${idx + 1}`),
          fromNodeId: from,
          toNodeId: to,
          lengthKm: 50.0,
          fiberType: "SSMF",
          attenuationDbPerKm: 0.2,
          dispersionPsPerNmKm: 16.7,
          pmdPsPerSqrtKm: 0.04,
          nonLinearCoeffPerWKm: 1.3,
          amplifiers: [],
        });
      });
    }
  }

  // 3. Ingest Channels / Demands
  const rawChannels = (data["channels"] || data["services"] || []) as Array<Record<string, unknown>>;
  for (const c of rawChannels) {
    const id = String(c["service-name"] || c["id"] || "");
    const sourceNodeId = String(c["source-node"] || c["from"] || "");
    const destinationNodeId = String(c["dest-node"] || c["to"] || "");
    if (!id || !sourceNodeId || !destinationNodeId) continue;

    const modRaw = String(c["modulation"] || "PM-16QAM").toUpperCase();
    const modulation = (
      ["PM-BPSK", "PM-QPSK", "PM-8QAM", "PM-16QAM", "PM-32QAM", "PM-64QAM"].includes(modRaw) ? modRaw : "PM-16QAM"
    ) as ModulationFormat;

    topo.addChannel({
      id,
      sourceNodeId,
      destinationNodeId,
      centerFrequencyThz: Number(c["frequency-thz"] || 193.1),
      baudRateGbaud: Number(c["baud-rate"] || 64),
      modulation,
      launchPowerDbm: Number(c["launch-power-dbm"] || 0.0),
      requiredOsnrDb: Number(c["required-osnr-db"] || 15.0),
      pathSpanIds: Array.isArray(c["path"]) ? (c["path"] as string[]) : [],
    });
  }

  return topo;
}
