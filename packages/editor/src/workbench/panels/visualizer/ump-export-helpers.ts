// SPDX-License-Identifier: AGPL-3.0-or-later

import type { AstmE3012UmpResult, MachiningProgram } from "@modelscript/cad";

export type UmpExportFormatId = "modelica" | "sysml2" | "ampl" | "fea" | "cfd" | "qif" | "gpss" | "opendss";

export interface UmpExportFormatOption {
  readonly id: UmpExportFormatId;
  readonly label: string;
  readonly extension: string;
}

export const UMP_EXPORT_FORMATS: readonly UmpExportFormatOption[] = [
  { id: "modelica", label: "Modelica (.mo)", extension: ".mo" },
  { id: "sysml2", label: "SysML v2 (.sysml)", extension: ".sysml" },
  { id: "ampl", label: "AMPL (.mod)", extension: ".mod" },
  { id: "fea", label: "FEA Deck (.inp)", extension: ".inp" },
  { id: "cfd", label: "CFD Thermal (.su2)", extension: ".su2" },
  { id: "qif", label: "QIF Metrology (.qif)", extension: ".qif" },
  { id: "gpss", label: "GPSS Factory (.gps)", extension: ".gps" },
  { id: "opendss", label: "OpenDSS (.dss)", extension: ".dss" },
];

function sanitizeIdent(raw: string, fallback = "MachiningUmp"): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  if (!cleaned) return fallback;
  return /^[0-9]/.test(cleaned) ? `M_${cleaned}` : cleaned;
}

function escapeXml(raw: string): string {
  return raw.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function generateModelicaUmp(ump: AstmE3012UmpResult, program: MachiningProgram): string {
  const modelName = sanitizeIdent(ump.programName, "MachiningUMP");
  const { inputs, transformations, outputs, material } = ump;
  return [
    `// ASTM E3012-20 NIST Unit Manufacturing Process (UMP) Modelica Projection`,
    `// Program: ${program.name} (${program.format.toUpperCase()}) | Material: ${material.name}`,
    `model ${modelName}_UMP`,
    `  parameter Real stockVolumeMm3 = ${inputs.stockVolumeMm3};`,
    `  parameter Real stockMassKg = ${inputs.stockMassKg};`,
    `  parameter Real densityKgPerM3 = ${material.densityKgPerM3};`,
    `  parameter Real specificCuttingEnergyJPerMm3 = ${material.specificCuttingEnergyJPerMm3};`,
    `  parameter Real cycleTimeSec = ${outputs.cycleTimeSec};`,
    `  parameter Real cuttingTimeSec = ${outputs.cuttingTimeSec};`,
    `  parameter Real gridCarbonKgPerKwh = 0.386;`,
    ``,
    `  Real energyKwh(start = 0);`,
    `  Real activePowerKw;`,
    `  Real scope2Co2Kg;`,
    `  Real swarfMassKg(start = ${outputs.swarfMassKg});`,
    `  Real finalPartMassKg;`,
    `  Real maxToolWearFraction(start = ${transformations.maxToolWearFraction});`,
    `  Real unitCostUsd(start = ${outputs.unitCostUsd});`,
    `equation`,
    `  activePowerKw = if time <= cuttingTimeSec then ${((outputs.activeCuttingEnergyKwh * 3600) / Math.max(0.001, outputs.cuttingTimeSec)).toFixed(4)} else 0.0;`,
    `  der(energyKwh) = (activePowerKw + 1.4 + (if time <= cuttingTimeSec then 0.6 else 0.0)) / 3600.0;`,
    `  scope2Co2Kg = energyKwh * gridCarbonKgPerKwh;`,
    `  finalPartMassKg = stockMassKg - swarfMassKg;`,
    `  annotation(experiment(StopTime = ${Math.max(0.1, outputs.cycleTimeSec)}));`,
    `end ${modelName}_UMP;`,
  ].join("\n");
}

function generateSysmlUmp(ump: AstmE3012UmpResult, program: MachiningProgram): string {
  const pkgName = sanitizeIdent(ump.programName, "MachiningUMP");
  const { inputs, ppi, transformations, outputs, material, collisions } = ump;
  return [
    `// ASTM E3012-20 NIST UMP SysML v2 Specification`,
    `package ${pkgName}_UMP {`,
    `  import ScalarValues::*;`,
    ``,
    `  part def MachiningProcessUMP {`,
    `    doc /* Standard: ${ump.standard} | Source: ${program.name} (${program.format}) */`,
    `    attribute materialId : String = "${material.id}";`,
    `    attribute stockMassKg : Real = ${inputs.stockMassKg};`,
    `    attribute stockEmbodiedCo2Kg : Real = ${inputs.stockEmbodiedCo2Kg};`,
    `    attribute segmentCount : Integer = ${ppi.segmentCount};`,
    `    attribute cycleTimeSec : Real = ${outputs.cycleTimeSec};`,
    `    attribute totalEnergyKwh : Real = ${outputs.totalEnergyKwh};`,
    `    attribute scope2Co2Kg : Real = ${outputs.scope2Co2Kg};`,
    `    attribute swarfMassKg : Real = ${outputs.swarfMassKg};`,
    `    attribute buyToFlyRatio : Real = ${outputs.buyToFlyRatio};`,
    `    attribute unitCostUsd : Real = ${outputs.unitCostUsd};`,
    `    attribute peakCuttingForceN : Real = ${transformations.peakCuttingForceN};`,
    `    attribute maxToolWearFraction : Real = ${transformations.maxToolWearFraction};`,
    `    attribute rapidCollisionCount : Integer = ${collisions.length};`,
    `  }`,
    ``,
    `  requirement def RapidCollisionSafetyReq {`,
    `    doc /* Rapid G00 moves must maintain positive clearance above machined stock. */`,
    `    attribute observedCollisions : Integer = ${collisions.length};`,
    `    require constraint { observedCollisions == 0 }`,
    `  }`,
    `}`,
  ].join("\n");
}

function generateAmplUmp(ump: AstmE3012UmpResult, program: MachiningProgram): string {
  const { operations, outputs, material } = ump;
  const ops = operations.length > 0 ? operations : [];
  const opNames = ops.map((op, i) => `OP_${i + 1}_${sanitizeIdent(op.opLabel, "Cut")}`);
  return [
    `# ASTM E3012-20 NIST UMP AMPL Cost & Energy Optimization Model`,
    `# Program: ${program.name} | Material: ${material.name}`,
    ``,
    `set OPS := { ${opNames.map((n) => `"${n}"`).join(", ")} };`,
    ``,
    `param base_cut_sec {OPS};`,
    `param op_energy_kwh {OPS};`,
    `param op_wear {OPS};`,
    `param machine_rate_usd_hr := 85.0;`,
    `param elec_rate_usd_kwh := 0.16;`,
    `param grid_co2_kg_kwh := 0.386;`,
    `param max_cycle_sec := ${(outputs.cycleTimeSec * 1.1).toFixed(3)};`,
    ``,
    `var feed_scale {o in OPS} >= 0.70, <= 1.35 := 1.0;`,
    ``,
    `minimize Total_Cost_And_Carbon:`,
    `  sum {o in OPS} (`,
    `    (base_cut_sec[o] / feed_scale[o]) / 3600.0 * machine_rate_usd_hr`,
    `    + op_energy_kwh[o] * (0.85 + 0.15 * feed_scale[o]) * (elec_rate_usd_kwh + 0.05 * grid_co2_kg_kwh)`,
    `  );`,
    ``,
    `subject to CycleTimeBudget:`,
    `  sum {o in OPS} (base_cut_sec[o] / feed_scale[o]) <= max_cycle_sec;`,
    ``,
    `subject to ToolLifeCap {o in OPS}:`,
    `  op_wear[o] * (feed_scale[o] ^ 1.4) <= 0.95;`,
    ``,
    `data;`,
    `param: base_cut_sec op_energy_kwh op_wear :=`,
    ...ops.map(
      (op, i) =>
        `  "${opNames[i]}"  ${op.cutTimeSec.toFixed(3)}  ${op.energyKwh.toFixed(5)}  ${op.toolWearFraction.toFixed(6)}`,
    ),
    `;`,
  ].join("\n");
}

function generateFeaDeckUmp(ump: AstmE3012UmpResult, program: MachiningProgram): string {
  const { min, max } = program.stock;
  const { material, transformations, outputs } = ump;
  const cx = ((min[0] + max[0]) * 0.5).toFixed(3);
  const cy = ((min[1] + max[1]) * 0.5).toFixed(3);
  const topZ = max[2].toFixed(3);
  const botZ = min[2].toFixed(3);
  return [
    `*HEADING`,
    `ASTM E3012-20 Machining Workpiece Structural FEA Deck - ${program.name}`,
    `** Material: ${material.name} | Swarf: ${outputs.swarfMassKg} kg | Peak Force: ${transformations.peakCuttingForceN} N`,
    `*NODE, NSET=STOCK_CORNERS`,
    `1, ${min[0].toFixed(3)}, ${min[1].toFixed(3)}, ${botZ}`,
    `2, ${max[0].toFixed(3)}, ${min[1].toFixed(3)}, ${botZ}`,
    `3, ${max[0].toFixed(3)}, ${max[1].toFixed(3)}, ${botZ}`,
    `4, ${min[0].toFixed(3)}, ${max[1].toFixed(3)}, ${botZ}`,
    `5, ${min[0].toFixed(3)}, ${min[1].toFixed(3)}, ${topZ}`,
    `6, ${max[0].toFixed(3)}, ${min[1].toFixed(3)}, ${topZ}`,
    `7, ${max[0].toFixed(3)}, ${max[1].toFixed(3)}, ${topZ}`,
    `8, ${min[0].toFixed(3)}, ${max[1].toFixed(3)}, ${topZ}`,
    `9, ${cx}, ${cy}, ${topZ}`,
    `*ELEMENT, TYPE=C3D8, ELSET=STOCK_VOL`,
    `1, 1, 2, 3, 4, 5, 6, 7, 8`,
    `*MATERIAL, NAME=${sanitizeIdent(material.id, "MAT1")}`,
    `*DENSITY`,
    `${(material.densityKgPerM3 * 1e-12).toExponential(4)}`,
    `*ELASTIC`,
    `${material.id.includes("Ti") ? "114000.0, 0.34" : material.id.includes("304") ? "193000.0, 0.29" : "69000.0, 0.33"}`,
    `*SOLID SECTION, ELSET=STOCK_VOL, MATERIAL=${sanitizeIdent(material.id, "MAT1")}`,
    `*BOUNDARY`,
    `1, 1, 3`,
    `2, 1, 3`,
    `3, 1, 3`,
    `4, 1, 3`,
    `*STEP`,
    `*STATIC`,
    `*CLOAD`,
    `9, 1, ${(transformations.peakCuttingForceN * 0.7).toFixed(2)}`,
    `9, 3, ${(-transformations.peakCuttingForceN * 0.35).toFixed(2)}`,
    `*NODE FILE`,
    `U`,
    `*EL FILE`,
    `S`,
    `*END STEP`,
  ].join("\n");
}

function generateCfdThermalUmp(ump: AstmE3012UmpResult, program: MachiningProgram): string {
  const { inputs, transformations, outputs, material } = ump;
  const heatPowerW = (transformations.peakCuttingPowerKw * 1000 * 0.72).toFixed(2);
  const coolantRateLs =
    outputs.cuttingTimeSec > 1e-3 ? (inputs.coolantVolumeL / outputs.cuttingTimeSec).toFixed(5) : "0.00200";
  return [
    `% ASTM E3012-20 NIST UMP SU2 Conjugate Heat Transfer / Spindle Cooling Config`,
    `% Program: ${program.name} | Material: ${material.name}`,
    `SOLVER= INC_NAVIER_STOKES`,
    `INC_ENERGY_EQUATION= YES`,
    `KIND_TURB_MODEL= SST`,
    `INC_DENSITY_INIT= 1.225`,
    `INC_VELOCITY_INIT= ( 0.0, 0.0, 2.5 )`,
    `INC_TEMPERATURE_INIT= 295.15`,
    `FREESTREAM_TEMPERATURE= 295.15`,
    `MU_CONSTANT= 1.85e-5`,
    `THERMAL_CONDUCTIVITY_CONSTANT= ${material.id.includes("6061") ? "167.0" : material.id.includes("7075") ? "130.0" : material.id.includes("Ti") ? "6.7" : "16.2"}`,
    `% Cutting heat generation (W) from peak power ${transformations.peakCuttingPowerKw} kW`,
    `% HEAT_SOURCE_W= ${heatPowerW}`,
    `% COOLANT_FLOW_L_PER_S= ${coolantRateLs}`,
    `% TOTAL_ENERGY_KWH= ${outputs.totalEnergyKwh}`,
    `MARKER_HEATFLUX= ( cut_zone, ${heatPowerW} )`,
    `MARKER_ISOTHERMAL= ( fixture_base, 295.15 )`,
    `ITER= 250`,
    `OUTPUT_FILES= ( RESTART, PARAVIEW )`,
  ].join("\n");
}

function generateQifUmp(ump: AstmE3012UmpResult, program: MachiningProgram): string {
  const { inputs, transformations, outputs, collisions, material } = ump;
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<QIFDocument xmlns="http://qifstandards.org/xsd/qif3" versionQIF="3.0.0">`,
    `  <Header>`,
    `    <Application><Name>ModelScript ASTM E3012 UMP</Name></Application>`,
    `    <Description>${escapeXml(program.name)} (${escapeXml(material.name)})</Description>`,
    `  </Header>`,
    `  <Product>`,
    `    <PartSet n="1">`,
    `      <Part id="1">`,
    `        <Name>${escapeXml(program.name)}</Name>`,
    `        <Material>${escapeXml(material.name)}</Material>`,
    `        <MassNominal unitName="kg">${outputs.finalPartMassKg}</MassNominal>`,
    `        <StockMassNominal unitName="kg">${inputs.stockMassKg}</StockMassNominal>`,
    `        <BuyToFlyRatio>${outputs.buyToFlyRatio}</BuyToFlyRatio>`,
    `      </Part>`,
    `    </PartSet>`,
    `  </Product>`,
    `  <Characteristics>`,
    `    <CharacteristicDefinitions n="2">`,
    `      <SurfaceTextureCharacteristicDefinition id="10">`,
    `        <Name>Machined Surface Ra</Name>`,
    `        <RoughnessMinimum unitName="um">${transformations.estimatedRaUm}</RoughnessMinimum>`,
    `      </SurfaceTextureCharacteristicDefinition>`,
    `      <OtherCharacteristicDefinition id="11">`,
    `        <Name>Rapid Collision Clearance</Name>`,
    `        <Description>Detected rapid collisions: ${collisions.length}</Description>`,
    `      </OtherCharacteristicDefinition>`,
    `    </CharacteristicDefinitions>`,
    `  </Characteristics>`,
    `  <Results>`,
    `    <MeasurementResultsSet n="1">`,
    `      <MeasurementResults id="100">`,
    `        <InspectionStatus><InspectionStatusEnum>${collisions.length === 0 ? "PASS" : "FAIL"}</InspectionStatusEnum></InspectionStatus>`,
    `      </MeasurementResults>`,
    `    </MeasurementResultsSet>`,
    `  </Results>`,
    `</QIFDocument>`,
  ].join("\n");
}

function generateGpssUmp(ump: AstmE3012UmpResult, program: MachiningProgram): string {
  const { outputs, operations } = ump;
  const lines = [
    `* ASTM E3012-20 NIST UMP GPSS Discrete-Event Machining Cell`,
    `* Program: ${program.name} | Unit Cost: $${outputs.unitCostUsd.toFixed(2)} | CO2e: ${outputs.scope2Co2Kg.toFixed(3)} kg`,
    `SIMULATE`,
    `CNC_CELL STORAGE 1`,
    `GENERATE ${Math.max(1, Math.round(outputs.cycleTimeSec * 1.15))}`,
    `QUEUE CELL_Q`,
    `SEIZE CNC_SPINDLE`,
    `DEPART CELL_Q`,
  ];
  if (operations.length > 0) {
    for (const op of operations) {
      lines.push(`* ${op.opLabel} (T${op.toolId}, Energy=${op.energyKwh.toFixed(4)} kWh)`);
      lines.push(`ADVANCE ${Math.max(0.01, op.cycleTimeSec).toFixed(3)}`);
    }
  } else {
    lines.push(`ADVANCE ${Math.max(0.01, outputs.cycleTimeSec).toFixed(3)}`);
  }
  lines.push(`RELEASE CNC_SPINDLE`);
  lines.push(`TERMINATE 1`);
  lines.push(`START 10`);
  lines.push(`END`);
  return lines.join("\n");
}

function generateOpenDssUmp(ump: AstmE3012UmpResult, program: MachiningProgram): string {
  const { outputs, transformations } = ump;
  const avgKw = outputs.cycleTimeSec > 1e-3 ? (outputs.totalEnergyKwh * 3600) / outputs.cycleTimeSec : 1.4;
  const peakKw = 1.4 + 0.6 + transformations.peakCuttingPowerKw;
  return [
    `! ASTM E3012-20 NIST UMP OpenDSS Electrical Feeder & Spindle Load Model`,
    `! Program: ${program.name} | Energy: ${outputs.totalEnergyKwh.toFixed(4)} kWh | Scope2 CO2e: ${outputs.scope2Co2Kg.toFixed(4)} kg`,
    `Clear`,
    `New Circuit.PlantFeeder basekv=0.48 pu=1.00 phases=3 bus1=MainBus`,
    `New Loadshape.CncCycle npts=4 minterval=${Math.max(0.001, outputs.cycleTimeSec / 240).toFixed(4)} mult=(1.0, ${(peakKw / Math.max(0.1, avgKw)).toFixed(3)}, ${(peakKw / Math.max(0.1, avgKw)).toFixed(3)}, 0.55)`,
    `New Load.CNC_Machine bus1=MainBus phases=3 kv=0.48 kw=${avgKw.toFixed(3)} pf=0.92 daily=CncCycle`,
    `Set Voltagebases=[0.48]`,
    `Calcvoltagebases`,
    `Solve`,
    `Show Powers kVA Elem`,
  ].join("\n");
}

export function generateUmpExport(
  formatId: UmpExportFormatId,
  ump: AstmE3012UmpResult,
  program: MachiningProgram,
): { label: string; filename: string; content: string } {
  const base = sanitizeIdent(program.name, "machining_ump").toLowerCase();
  switch (formatId) {
    case "modelica":
      return { label: "Modelica (.mo)", filename: `${base}_ump.mo`, content: generateModelicaUmp(ump, program) };
    case "sysml2":
      return { label: "SysML v2 (.sysml)", filename: `${base}_ump.sysml`, content: generateSysmlUmp(ump, program) };
    case "ampl":
      return { label: "AMPL (.mod)", filename: `${base}_ump.mod`, content: generateAmplUmp(ump, program) };
    case "fea":
      return { label: "FEA Deck (.inp)", filename: `${base}_ump.inp`, content: generateFeaDeckUmp(ump, program) };
    case "cfd":
      return { label: "CFD Thermal (.su2)", filename: `${base}_ump.su2`, content: generateCfdThermalUmp(ump, program) };
    case "qif":
      return { label: "QIF Metrology (.qif)", filename: `${base}_ump.qif`, content: generateQifUmp(ump, program) };
    case "gpss":
      return { label: "GPSS Factory (.gps)", filename: `${base}_ump.gps`, content: generateGpssUmp(ump, program) };
    case "opendss":
      return { label: "OpenDSS (.dss)", filename: `${base}_ump.dss`, content: generateOpenDssUmp(ump, program) };
  }
}
