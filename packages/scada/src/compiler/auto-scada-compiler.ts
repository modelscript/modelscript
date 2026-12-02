// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Feature 1: Zero-Touch Electric Auto-SCADA Compiler.
 * Compiles IEC 61850 SCL (.scd/.cid), IEEE 1815 DNP3 point maps, and grid topology
 * models into a persistent ISA-95 Electric UNS, sidecar exports (OPC UA / Ignition / Sparkplug B),
 * a live ISA-101 Single-Line Diagram, and integer-indexed Arena DAE bindings.
 */

import { cgmesToPsse, parseCgmesRdf } from "@modelscript/cgmes";
import { buildElectricSldDiagram, type ElectricSldDiagram } from "@modelscript/diagram";
import { parseDnp3, type Dnp3DeviceProfile } from "@modelscript/dnp3";
import { BusType, parseRaw, type PsseCase } from "@modelscript/psse";
import { parseSclXml, sclToGridTopology, validateGooseStreams, type SclDocument } from "@modelscript/scl";
import type {
  ElectricBranchEdge,
  ElectricBreakerDevice,
  ElectricBusNode,
  ElectricGeneratorDevice,
  ElectricTagDef,
  ElectricTopologyModel,
  TagToDaeBinding,
} from "../types.js";
import {
  exportIgnitionUdtJson,
  exportOpcUaNodeSet2Xml,
  exportSparkplugBBirthPayload,
  type IgnitionUdtDocument,
  type SparkplugBBirthPayload,
} from "../uns/exporters.js";
import { buildElectricUnsTopic } from "../uns/tag-engine.js";

export interface ElectricScadaCompileInput {
  balancingAuthority?: string | undefined;
  substationName?: string | undefined;
  sclXml?: string | undefined;
  dnp3Source?: string | undefined;
  psseRaw?: string | undefined;
  cgmesXml?: string | undefined;
  gridModel?: ElectricTopologyModel | undefined;
}

export interface AutoScadaDiagnostic {
  severity: "error" | "warning" | "info";
  code: string;
  message: string;
}

export interface ElectricScadaCompiledOutput {
  substationName: string;
  topology: ElectricTopologyModel;
  tags: ElectricTagDef[];
  daeBindings: TagToDaeBinding[];
  sld: ElectricSldDiagram;
  sidecarExports: {
    opcUaNodeSet2Xml: string;
    ignitionUdtJson: IgnitionUdtDocument;
    sparkplugBBirth: SparkplugBBirthPayload;
  };
  diagnostics: AutoScadaDiagnostic[];
}

/**
 * Compiles engineering artifacts (.scd, .dnp3, CGMES/PSS®E topology) into a complete Electric SCADA bundle.
 */
export function compileElectricScada(input: ElectricScadaCompileInput): ElectricScadaCompiledOutput {
  const ba = input.balancingAuthority ?? "ERCOT";
  const diagnostics: AutoScadaDiagnostic[] = [];
  const tags: ElectricTagDef[] = [];
  const daeBindings: TagToDaeBinding[] = [];

  let sclDoc: SclDocument | undefined;
  let dnp3Profile: Dnp3DeviceProfile | undefined;

  if (input.sclXml) {
    sclDoc = parseSclXml(input.sclXml);
    const goose = validateGooseStreams(sclDoc);
    for (const gDiag of goose.diagnostics) {
      diagnostics.push({
        severity: gDiag.severity,
        code: `SCL_${gDiag.code}`,
        message: gDiag.message,
      });
    }
  }

  if (input.dnp3Source) {
    dnp3Profile = parseDnp3(input.dnp3Source);
  }

  // Construct or augment topology (priority: explicit gridModel -> psseRaw -> cgmesXml -> sclXml)
  let topology: ElectricTopologyModel;
  if (input.gridModel) {
    topology = structuredClone(input.gridModel);
  } else if (input.psseRaw) {
    const psseCase = parseRaw(input.psseRaw);
    topology = psseCaseToTopologyModel(psseCase, input.substationName ?? (psseCase.title1.trim() || "PSSE_Grid"));
  } else if (input.cgmesXml) {
    const cgmesModel = parseCgmesRdf(input.cgmesXml);
    const converted = cgmesToPsse(cgmesModel);
    topology = psseCaseToTopologyModel(converted.psseCase, input.substationName ?? "CGMES_Grid");
  } else {
    topology = buildTopologyFromScl(sclDoc, input.substationName ?? "Substation_1");
  }

  const subName = input.substationName ?? topology.substationName;
  let nextDaeVarIdx = 0;

  const pushTag = (def: ElectricTagDef, daeVarName: string): void => {
    tags.push(def);
    daeBindings.push({
      tagId: def.tagId,
      daeVarIndex: nextDaeVarIdx++,
      daeVarName,
      unit: def.unit,
      scale: def.scale ?? 1.0,
      offset: def.offset ?? 0.0,
    });
  };

  // 1. Emit Bus Voltage & Angle tags
  for (const bus of topology.buses) {
    const addr = {
      balancingAuthority: ba,
      substation: subName,
      voltageKv: bus.baseKv,
      bay: bus.bay ?? bus.busId,
      ied: `IED_${bus.busId}`,
      lnClass: "MMXU",
      doName: "PhV",
    };
    pushTag(
      {
        tagId: `${subName}.${bus.busId}.VM_PU`,
        topic: buildElectricUnsTopic(addr),
        address: addr,
        dataType: "REAL",
        unit: "pu",
        description: `Bus ${bus.name} voltage magnitude (${bus.baseKv} kV)`,
        minValue: bus.minVmPu,
        maxValue: bus.maxVmPu,
        deadbandAbs: 0.001,
        controllable: false,
        iec61850Ref: `${addr.ied}/MMXU1.PhV.phsA.cVal.mag.f`,
        opcUaNodeId: `ns=1;s=${subName}.${bus.busId}.VM_PU`,
      },
      `bus.${bus.busId}.vm_pu`,
    );
  }

  // 2. Emit Breaker / Switch tags from topology + link DNP3 points if present
  const dnp3BoByName = new Map((dnp3Profile?.binaryOutputs ?? []).map((bo) => [bo.name.toLowerCase(), bo]));
  const dnp3BiByName = new Map((dnp3Profile?.binaryInputs ?? []).map((bi) => [bi.name.toLowerCase(), bi]));

  for (const brk of topology.breakers) {
    const matchedBo = dnp3BoByName.get(brk.name.toLowerCase()) ?? dnp3BoByName.get(brk.deviceId.toLowerCase());
    const matchedBi = dnp3BiByName.get(brk.name.toLowerCase()) ?? dnp3BiByName.get(brk.deviceId.toLowerCase());
    const tagId = brk.tagId ?? `${subName}.${brk.bay}.${brk.deviceId}.POS`;
    brk.tagId = tagId;

    const lnClass = brk.kind === "CBR" ? "XCBR" : "XSWI";
    const addr = {
      balancingAuthority: ba,
      substation: subName,
      voltageKv: topology.buses[0]?.baseKv ?? 138,
      bay: brk.bay,
      ied: `IED_${brk.bay}`,
      lnClass,
      doName: "Pos",
    };
    pushTag(
      {
        tagId,
        topic: buildElectricUnsTopic(addr),
        address: addr,
        dataType: "BOOL",
        unit: "state",
        description: `${brk.kind} ${brk.name} position (true=CLOSED, false=OPEN)`,
        controllable: true,
        dnp3PointIndex: matchedBo?.index ?? matchedBi?.index,
        dnp3PointType: matchedBo ? "BO" : matchedBi ? "BI" : undefined,
        iec61850Ref: `${addr.ied}/${lnClass}1.Pos.stVal`,
        opcUaNodeId: `ns=1;s=${tagId}`,
      },
      `breaker.${brk.deviceId}.closed`,
    );
  }

  // 3. Emit Generator / BESS P & Q tags
  for (const gen of topology.generators) {
    const addrP = {
      balancingAuthority: ba,
      substation: subName,
      voltageKv: topology.buses.find((b) => b.busId === gen.busId)?.baseKv ?? 138,
      bay: gen.busId,
      ied: `IED_${gen.genId}`,
      lnClass: "MMXU",
      doName: "TotW",
    };
    pushTag(
      {
        tagId: `${subName}.${gen.genId}.P_MW`,
        topic: buildElectricUnsTopic(addrP),
        address: addrP,
        dataType: "REAL",
        unit: "MW",
        description: `${gen.name} active power`,
        minValue: gen.pMinMw,
        maxValue: gen.pMaxMw,
        deadbandAbs: 0.05,
        controllable: true,
        opcUaNodeId: `ns=1;s=${subName}.${gen.genId}.P_MW`,
      },
      `gen.${gen.genId}.p_mw`,
    );
  }

  // 4. Emit SCL Logical Node FCDA tags & DNP3 Analog Inputs not already mapped
  if (sclDoc) {
    for (const [iedName, ied] of sclDoc.ieds) {
      for (const [, ap] of ied.accessPoints) {
        for (const [ldInst, ld] of ap.server?.logicalDevices ?? []) {
          for (const [, ln] of ld.logicalNodes) {
            for (const [, ds] of ln.dataSets) {
              for (const fcda of ds.fcdaList) {
                const tagId = `${subName}.${iedName}.${fcda.lnClass}.${fcda.doName}`;
                if (tags.some((t) => t.tagId === tagId)) continue;
                const addr = {
                  balancingAuthority: ba,
                  substation: subName,
                  voltageKv: topology.buses[0]?.baseKv ?? 138,
                  bay: ldInst,
                  ied: iedName,
                  lnClass: fcda.lnClass,
                  doName: fcda.doName,
                };
                pushTag(
                  {
                    tagId,
                    topic: buildElectricUnsTopic(addr),
                    address: addr,
                    dataType: fcda.fc === "MX" ? "REAL" : "BOOL",
                    unit: fcda.fc === "MX" ? "pu" : "state",
                    controllable: fcda.fc === "CO",
                    iec61850Ref: `${iedName}/${ldInst}/${fcda.lnClass}${fcda.lnInst ?? ""}.${fcda.doName}`,
                    opcUaNodeId: `ns=1;s=${tagId}`,
                  },
                  `scl.${iedName}.${fcda.lnClass}.${fcda.doName}`,
                );
              }
            }
          }
        }
      }
    }
  }

  if (dnp3Profile) {
    for (const ai of dnp3Profile.analogInputs) {
      const tagId = `${subName}.DNP3_${dnp3Profile.outstationAddress}.AI_${ai.index}.${ai.name}`;
      const addr = {
        balancingAuthority: ba,
        substation: subName,
        voltageKv: topology.buses[0]?.baseKv ?? 138,
        bay: `RTU_${dnp3Profile.outstationAddress}`,
        ied: dnp3Profile.deviceName,
        lnClass: "MMXU",
        doName: ai.name,
      };
      pushTag(
        {
          tagId,
          topic: buildElectricUnsTopic(addr),
          address: addr,
          dataType: "REAL",
          unit: ai.units || "eng",
          deadbandAbs: ai.deadband ?? 0.01,
          scale: ai.scalingMultiplier ?? 1.0,
          offset: ai.scalingOffset ?? 0.0,
          controllable: false,
          dnp3PointIndex: ai.index,
          dnp3PointType: "AI",
          opcUaNodeId: `ns=1;s=${tagId}`,
        },
        `dnp3.ai_${ai.index}`,
      );
    }
    for (const ao of dnp3Profile.analogOutputs) {
      const tagId = `${subName}.DNP3_${dnp3Profile.outstationAddress}.AO_${ao.index}.${ao.name}`;
      const addr = {
        balancingAuthority: ba,
        substation: subName,
        voltageKv: topology.buses[0]?.baseKv ?? 138,
        bay: `RTU_${dnp3Profile.outstationAddress}`,
        ied: dnp3Profile.deviceName,
        lnClass: "DGEN",
        doName: ao.name,
      };
      pushTag(
        {
          tagId,
          topic: buildElectricUnsTopic(addr),
          address: addr,
          dataType: "REAL",
          unit: ao.units ?? "eng",
          minValue: ao.minVal,
          maxValue: ao.maxVal,
          controllable: true,
          dnp3PointIndex: ao.index,
          dnp3PointType: "AO",
          opcUaNodeId: `ns=1;s=${tagId}`,
        },
        `dnp3.ao_${ao.index}`,
      );
    }
  }

  // Drift / integrity checks
  if (topology.breakers.length > 0 && dnp3Profile && dnp3Profile.binaryOutputs.length === 0) {
    diagnostics.push({
      severity: "warning",
      code: "DRIFT_UNMAPPED_DNP3_CONTROLS",
      message: `Substation '${subName}' has ${topology.breakers.length} breakers but DNP3 profile defines 0 BinaryOutputs.`,
    });
  }

  const sld = buildElectricSldDiagram({
    substationName: subName,
    buses: topology.buses,
    branches: topology.branches,
    breakers: topology.breakers,
    generators: topology.generators,
  });

  const opcUaNodeSet2Xml = exportOpcUaNodeSet2Xml(tags);
  const ignitionUdtJson = exportIgnitionUdtJson(tags, `${subName}_ElectricUNS`);
  const sparkplugBBirth = exportSparkplugBBirthPayload(ba, subName, `${subName}_EdgeGW`, tags);

  return {
    substationName: subName,
    topology,
    tags,
    daeBindings,
    sld,
    sidecarExports: {
      opcUaNodeSet2Xml,
      ignitionUdtJson,
      sparkplugBBirth,
    },
    diagnostics,
  };
}

function buildTopologyFromScl(sclDoc: SclDocument | undefined, fallbackName: string): ElectricTopologyModel {
  if (!sclDoc) {
    return {
      modelId: fallbackName,
      substationName: fallbackName,
      baseMva: 100,
      frequencyHz: 60,
      buses: [],
      branches: [],
      breakers: [],
      generators: [],
    };
  }

  const sclTopo = sclToGridTopology(sclDoc);
  const buses: ElectricBusNode[] = [];
  const busSeen = new Set<string>();

  for (const n of sclTopo.nodes) {
    if (busSeen.has(n.connectivityNode)) continue;
    busSeen.add(n.connectivityNode);
    buses.push({
      busId: n.connectivityNode,
      name: n.name,
      baseKv: n.voltageKv,
      vmPu: 1.0,
      vaDeg: 0,
      minVmPu: 0.95,
      maxVmPu: 1.05,
      pLoadMw: 0,
      qLoadMvar: 0,
      isSlack: buses.length === 0,
      bay: n.bayName,
    });
  }

  const breakers: ElectricBreakerDevice[] = [];
  const branches: ElectricBranchEdge[] = [];

  for (const eq of sclTopo.equipment) {
    if (!busSeen.has(eq.fromNode)) {
      busSeen.add(eq.fromNode);
      buses.push({
        busId: eq.fromNode,
        name: eq.fromNode,
        baseKv: eq.voltageKv,
        vmPu: 1.0,
        vaDeg: 0,
        minVmPu: 0.95,
        maxVmPu: 1.05,
        pLoadMw: 0,
        qLoadMvar: 0,
        isSlack: buses.length === 0,
        bay: eq.bayName,
      });
    }
    if (!busSeen.has(eq.toNode)) {
      busSeen.add(eq.toNode);
      buses.push({
        busId: eq.toNode,
        name: eq.toNode,
        baseKv: eq.voltageKv,
        vmPu: 1.0,
        vaDeg: 0,
        minVmPu: 0.95,
        maxVmPu: 1.05,
        pLoadMw: 0,
        qLoadMvar: 0,
        bay: eq.bayName,
      });
    }

    if (eq.type === "CBR" || eq.type === "DIS") {
      breakers.push({
        deviceId: eq.name,
        name: eq.name,
        kind: eq.type,
        fromBusId: eq.fromNode,
        toBusId: eq.toNode,
        bay: eq.bayName,
        closed: true,
        loadBreakCapable: eq.type === "CBR",
      });
    } else if (eq.type === "PTR" || eq.type === "LIN") {
      branches.push({
        branchId: eq.name,
        name: eq.name,
        fromBusId: eq.fromNode,
        toBusId: eq.toNode,
        kind: eq.type === "PTR" ? "TRANSFORMER" : "LINE",
        rPu: 0.005,
        xPu: 0.05,
        rateMva: 100,
        inService: true,
      });
    }
  }

  return {
    modelId: sclTopo.substationName,
    substationName: sclTopo.substationName,
    baseMva: 100,
    frequencyHz: 60,
    buses,
    branches,
    breakers,
    generators: [],
  };
}

/**
 * Converts a parsed PSS/E `PsseCase` (from `.raw` or `cgmesToPsse`) into an `ElectricTopologyModel`.
 */
export function psseCaseToTopologyModel(psseCase: PsseCase, substationName: string): ElectricTopologyModel {
  const loadByBus = new Map<number, { p: number; q: number }>();
  for (const l of psseCase.loads) {
    if (l.status === 0) continue;
    const prev = loadByBus.get(l.i) ?? { p: 0, q: 0 };
    prev.p += l.pl;
    prev.q += l.ql;
    loadByBus.set(l.i, prev);
  }

  const buses: ElectricBusNode[] = [];
  for (const b of psseCase.buses.values()) {
    if (b.ide === BusType.Isolated) continue;
    const load = loadByBus.get(b.i) ?? { p: 0, q: 0 };
    buses.push({
      busId: `Bus${b.i}`,
      name: b.name.trim() || `Bus ${b.i}`,
      baseKv: b.baseKv > 0 ? b.baseKv : 138,
      vmPu: b.vm > 0 ? b.vm : 1.0,
      vaDeg: b.va,
      minVmPu: b.nvlo ?? 0.95,
      maxVmPu: b.nvhi ?? 1.05,
      pLoadMw: load.p,
      qLoadMvar: load.q,
      isSlack: b.ide === BusType.Swing,
      isEnergized: true,
    });
  }

  const branches: ElectricBranchEdge[] = [];
  for (const br of psseCase.branches) {
    branches.push({
      branchId: `BR_${br.i}_${br.j}_${br.ckt.trim() || "1"}`,
      name: `Line ${br.i}-${br.j}`,
      fromBusId: `Bus${br.i}`,
      toBusId: `Bus${br.j}`,
      kind: "LINE",
      rPu: br.r,
      xPu: br.x !== 0 ? br.x : 0.05,
      rateMva: br.rateA > 0 ? br.rateA : 100,
      inService: br.st !== 0,
    });
  }

  for (const xf of psseCase.transformers) {
    branches.push({
      branchId: `XF_${xf.i}_${xf.j}_${xf.ckt.trim() || "1"}`,
      name: xf.name.trim() || `Xfmr ${xf.i}-${xf.j}`,
      fromBusId: `Bus${xf.i}`,
      toBusId: `Bus${xf.j}`,
      kind: "TRANSFORMER",
      rPu: xf.r12,
      xPu: xf.x12 !== 0 ? xf.x12 : 0.08,
      rateMva: xf.rata1 > 0 ? xf.rata1 : 100,
      tapRatio: xf.windv1 > 0 ? xf.windv1 : 1.0,
      inService: xf.stat !== 0,
    });
  }

  const breakers: ElectricBreakerDevice[] = [];
  for (const sw of psseCase.systemSwitchingDevices ?? []) {
    breakers.push({
      deviceId: sw.name.trim() || `SW_${sw.i}_${sw.j}`,
      name: sw.name.trim() || `SW_${sw.i}_${sw.j}`,
      kind: sw.stype === 2 ? "CBR" : "DIS",
      fromBusId: `Bus${sw.i}`,
      toBusId: `Bus${sw.j}`,
      bay: `Bay_${sw.i}`,
      closed: sw.stat !== 0,
      loadBreakCapable: sw.stype === 2,
    });
  }

  const generators: ElectricGeneratorDevice[] = [];
  for (const g of psseCase.generators) {
    generators.push({
      genId: `G_${g.i}_${g.id.trim() || "1"}`,
      name: `Gen ${g.i}-${g.id.trim() || "1"}`,
      busId: `Bus${g.i}`,
      kind: "SYNC_GEN",
      pMw: g.pg,
      qMvar: g.qg,
      pMinMw: g.pb,
      pMaxMw: g.pt > g.pb ? g.pt : Math.max(100, g.pg * 1.5),
      qMinMvar: g.qb,
      qMaxMvar: g.qt > g.qb ? g.qt : Math.max(50, Math.abs(g.qg) * 1.5),
      inService: g.stat !== 0,
    });
  }

  return {
    modelId: substationName,
    substationName,
    baseMva: psseCase.header.sbase > 0 ? psseCase.header.sbase : 100,
    frequencyHz: psseCase.header.basfrq > 0 ? psseCase.header.basfrq : 60,
    buses,
    branches,
    breakers,
    generators,
  };
}
