// SPDX-License-Identifier: AGPL-3.0-or-later

import type { FactoryLayoutModel } from "./layout-types.js";

function sanitizeUsdIdent(raw: string, used: Set<string>): string {
  let cleaned = raw.replace(/[^A-Za-z0-9_]/g, "_");
  if (!/^[A-Za-z_]/.test(cleaned)) {
    cleaned = `_${cleaned}`;
  }
  if (cleaned.length === 0) {
    cleaned = "_Prim";
  }
  let candidate = cleaned;
  let counter = 2;
  while (used.has(candidate)) {
    candidate = `${cleaned}_${counter}`;
    counter++;
  }
  used.add(candidate);
  return candidate;
}

function escapeUsdString(raw: string): string {
  return raw.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function fmtNum(n: number): string {
  return Number.isInteger(n) ? `${n}.0` : `${Number(n.toFixed(3))}`;
}

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function buildPbrMaterial(
  name: string,
  diffuseRgb: [number, number, number],
  roughness: number,
  metallic: number,
): string {
  return [
    `        def Material "${name}"`,
    `        {`,
    `            token outputs:surface.connect = </Factory/Looks/${name}/PBRShader.outputs:surface>`,
    `            def Shader "PBRShader"`,
    `            {`,
    `                uniform token info:id = "UsdPreviewSurface"`,
    `                color3f inputs:diffuseColor = (${fmtNum(diffuseRgb[0])}, ${fmtNum(diffuseRgb[1])}, ${fmtNum(diffuseRgb[2])})`,
    `                float inputs:metallic = ${fmtNum(metallic)}`,
    `                float inputs:roughness = ${fmtNum(roughness)}`,
    `                token outputs:surface`,
    `            }`,
    `        }`,
  ].join("\n");
}

/**
 * Export a factory layout model to SimReady OpenUSD ASCII (`#usda 1.0`) scene format
 * containing `FloorShell`, PBR `Looks` materials, `Stations`, `Robots`, `Buffers`, and `AgvCorridors`.
 */
export function exportFactoryLayoutToUsda(layout: FactoryLayoutModel): string {
  const { shell, stations, robots, buffers, agvPaths } = layout;
  const lines: string[] = [
    `#usda 1.0`,
    `(`,
    `    defaultPrim = "Factory"`,
    `    doc = "SimReady OpenUSD factory layout for ${escapeUsdString(layout.factoryId)}"`,
    `    metersPerUnit = 0.001`,
    `    upAxis = "Z"`,
    `)`,
    ``,
    `def Xform "Factory" (`,
    `    kind = "assembly"`,
    `)`,
    `{`,
    `    custom string mfg:factoryId = "${escapeUsdString(layout.factoryId)}"`,
    `    custom double mfg:totalPowerKw = ${fmtNum(layout.totalPowerKw)}`,
    `    custom double mfg:totalFlowDistanceMm = ${fmtNum(layout.totalFlowDistanceMm)}`,
    ``,
    `    def Scope "Looks"`,
    `    {`,
    buildPbrMaterial("FloorMat", [0.22, 0.24, 0.27], 0.85, 0.05),
    buildPbrMaterial("StationMat", [0.18, 0.45, 0.72], 0.35, 0.7),
    buildPbrMaterial("RobotMat", [0.95, 0.76, 0.08], 0.3, 0.6),
    buildPbrMaterial("BufferMat", [0.25, 0.62, 0.42], 0.55, 0.3),
    buildPbrMaterial("AgvCorridorMat", [0.92, 0.42, 0.12], 0.5, 0.1),
    `    }`,
    ``,
    `    def Xform "FloorShell"`,
    `    {`,
    `        custom double mfg:widthMm = ${fmtNum(shell.widthMm)}`,
    `        custom double mfg:depthMm = ${fmtNum(shell.depthMm)}`,
    `        custom double mfg:ceilingHeightMm = ${fmtNum(shell.ceilingHeightMm)}`,
    `        custom double mfg:aisleWidthMm = ${fmtNum(shell.aisleWidthMm)}`,
    `        custom double mfg:maxPowerKw = ${fmtNum(shell.maxPowerKw)}`,
    `        def Cube "FloorSlab"`,
    `        {`,
    `            rel material:binding = </Factory/Looks/FloorMat>`,
    `            double size = 1.0`,
    `            double3 xformOp:scale = (${fmtNum(shell.widthMm)}, ${fmtNum(shell.depthMm)}, 200.0)`,
    `            double3 xformOp:translate = (${fmtNum(shell.widthMm / 2)}, ${fmtNum(shell.depthMm / 2)}, -100.0)`,
    `            uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:scale"]`,
    `        }`,
    `        def Cube "LoadingDock"`,
    `        {`,
    `            rel material:binding = </Factory/Looks/FloorMat>`,
    `            double size = 1.0`,
    `            double3 xformOp:scale = (800.0, 1200.0, 100.0)`,
    `            double3 xformOp:translate = (${fmtNum(shell.loadingDockMm[0])}, ${fmtNum(shell.loadingDockMm[1])}, ${fmtNum(shell.loadingDockMm[2] + 50)})`,
    `            uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:scale"]`,
    `        }`,
    `        def Cube "ShippingDock"`,
    `        {`,
    `            rel material:binding = </Factory/Looks/FloorMat>`,
    `            double size = 1.0`,
    `            double3 xformOp:scale = (800.0, 1200.0, 100.0)`,
    `            double3 xformOp:translate = (${fmtNum(shell.shippingDockMm[0])}, ${fmtNum(shell.shippingDockMm[1])}, ${fmtNum(shell.shippingDockMm[2] + 50)})`,
    `            uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:scale"]`,
    `        }`,
    `    }`,
    ``,
    `    def Xform "Stations"`,
    `    {`,
  ];

  const stationIdents = new Set<string>();
  for (const st of stations) {
    const primName = sanitizeUsdIdent(st.instanceId, stationIdents);
    lines.push(
      `        def Xform "${primName}"`,
      `        {`,
      `            custom string mfg:stationId = "${escapeUsdString(st.stationId)}"`,
      `            custom string mfg:instanceId = "${escapeUsdString(st.instanceId)}"`,
      `            custom string mfg:label = "${escapeUsdString(st.label)}"`,
      `            custom string mfg:umpKind = "${escapeUsdString(st.umpKind)}"`,
      `            custom string mfg:machinePackage = "${escapeUsdString(st.machinePackage)}"`,
      `            custom double mfg:powerKw = ${fmtNum(st.footprint.powerKw)}`,
    );
    if (st.footprint.urdfAssetUri !== undefined) {
      lines.push(`            custom string mfg:urdfAssetUri = "${escapeUsdString(st.footprint.urdfAssetUri)}"`);
    }
    lines.push(
      `            double3 xformOp:translate = (${fmtNum(st.positionMm[0])}, ${fmtNum(st.positionMm[1])}, ${fmtNum(st.positionMm[2])})`,
      `            uniform token[] xformOpOrder = ["xformOp:translate"]`,
      `            def Cube "Envelope"`,
      `            {`,
      `                rel material:binding = </Factory/Looks/StationMat>`,
      `                double size = 1.0`,
      `                double3 xformOp:scale = (${fmtNum(st.footprint.widthMm)}, ${fmtNum(st.footprint.depthMm)}, ${fmtNum(st.footprint.heightMm)})`,
      `                double3 xformOp:translate = (0.0, 0.0, ${fmtNum(st.footprint.heightMm / 2)})`,
      `                uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:scale"]`,
      `            }`,
      `        }`,
    );
  }
  lines.push(`    }`, ``, `    def Xform "Robots"`, `    {`);

  const robotIdents = new Set<string>();
  for (const robot of robots) {
    const primName = sanitizeUsdIdent(robot.robotId, robotIdents);
    const served = robot.servedStationIds.map((id) => `"${escapeUsdString(id)}"`).join(", ");
    lines.push(
      `        def Xform "${primName}"`,
      `        {`,
      `            custom string mfg:robotId = "${escapeUsdString(robot.robotId)}"`,
      `            custom string mfg:urdfPackage = "${escapeUsdString(robot.urdfPackage)}"`,
      `            custom double mfg:reachRadiusMm = ${fmtNum(robot.reachRadiusMm)}`,
      `            custom string[] mfg:servedStationIds = [${served}]`,
      `            double3 xformOp:translate = (${fmtNum(robot.positionMm[0])}, ${fmtNum(robot.positionMm[1])}, ${fmtNum(robot.positionMm[2])})`,
      `            uniform token[] xformOpOrder = ["xformOp:translate"]`,
      `            def Cylinder "Pedestal"`,
      `            {`,
      `                rel material:binding = </Factory/Looks/RobotMat>`,
      `                uniform token axis = "Z"`,
      `                double height = 1600.0`,
      `                double radius = 300.0`,
      `                double3 xformOp:translate = (0.0, 0.0, 800.0)`,
      `                uniform token[] xformOpOrder = ["xformOp:translate"]`,
      `            }`,
      `        }`,
    );
  }
  lines.push(`    }`, ``, `    def Xform "Buffers"`, `    {`);

  const bufferIdents = new Set<string>();
  for (const buf of buffers) {
    const primName = sanitizeUsdIdent(buf.bufferId, bufferIdents);
    lines.push(
      `        def Xform "${primName}"`,
      `        {`,
      `            custom string mfg:bufferId = "${escapeUsdString(buf.bufferId)}"`,
      `            custom int mfg:capacity = ${Math.round(buf.capacity)}`,
      `            custom string mfg:upstreamStationId = "${escapeUsdString(buf.upstreamStationId)}"`,
      `            custom string mfg:downstreamStationId = "${escapeUsdString(buf.downstreamStationId)}"`,
      `            double3 xformOp:translate = (${fmtNum(buf.positionMm[0])}, ${fmtNum(buf.positionMm[1])}, ${fmtNum(buf.positionMm[2])})`,
      `            uniform token[] xformOpOrder = ["xformOp:translate"]`,
      `            def Cube "Rack"`,
      `            {`,
      `                rel material:binding = </Factory/Looks/BufferMat>`,
      `                double size = 1.0`,
      `                double3 xformOp:scale = (${fmtNum(buf.widthMm)}, ${fmtNum(buf.depthMm)}, 1200.0)`,
      `                double3 xformOp:translate = (0.0, 0.0, 600.0)`,
      `                uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:scale"]`,
      `            }`,
      `        }`,
    );
  }
  lines.push(`    }`, ``, `    def Xform "AgvCorridors"`, `    {`);

  const agvIdents = new Set<string>();
  for (const edge of agvPaths) {
    const primName = sanitizeUsdIdent(edge.edgeId, agvIdents);
    const pts = edge.waypointsMm.map((pt) => `(${fmtNum(pt[0])}, ${fmtNum(pt[1])}, ${fmtNum(pt[2] + 20)})`).join(", ");
    const widths = edge.waypointsMm.map(() => "400.0").join(", ");
    lines.push(
      `        def BasisCurves "${primName}"`,
      `        {`,
      `            rel material:binding = </Factory/Looks/AgvCorridorMat>`,
      `            custom string mfg:fromId = "${escapeUsdString(edge.fromId)}"`,
      `            custom string mfg:toId = "${escapeUsdString(edge.toId)}"`,
      `            custom double mfg:lengthMm = ${fmtNum(edge.lengthMm)}`,
      `            custom double mfg:partsPerHour = ${fmtNum(edge.partsPerHour)}`,
      `            uniform token type = "linear"`,
      `            int[] curveVertexCounts = [${edge.waypointsMm.length}]`,
      `            point3f[] points = [${pts}]`,
      `            float[] widths = [${widths}]`,
      `        }`,
    );
  }

  lines.push(`    }`, `}`, ``);
  return lines.join("\n");
}

function xmlAttr(name: string, value: string | number | boolean, dataType: string): string {
  return `          <Attribute Name="${escapeXml(name)}" AttributeDataType="${escapeXml(dataType)}"><Value>${escapeXml(String(value))}</Value></Attribute>`;
}

/**
 * Export a factory layout model to AutomationML CAEX 2.15 (`<CAEXFile>`) XML containing
 * the factory hierarchy (`InternalElement` nodes for stations, robots, buffers, and AGV paths).
 */
export function exportFactoryLayoutToAml(layout: FactoryLayoutModel): string {
  const { shell, stations, robots, buffers, agvPaths } = layout;
  let idSeq = 1;
  const nextId = (prefix: string): string => `${prefix}-${idSeq++}`;

  const lines: string[] = [
    `<?xml version="1.0" encoding="utf-8"?>`,
    `<CAEXFile FileName="${escapeXml(layout.factoryId)}.aml" SchemaVersion="2.15" xsi:noNamespaceSchemaLocation="CAEX_ClassModel_V2.15.xsd" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">`,
    `  <AdditionalInformation AutomationMLVersion="2.0" />`,
    `  <InstanceHierarchy Name="FactoryLayout">`,
    `    <InternalElement Name="${escapeXml(layout.factoryId)}" ID="${escapeXml(nextId("factory"))}">`,
    `      <Attribute Name="widthMm" AttributeDataType="xs:double"><Value>${shell.widthMm}</Value></Attribute>`,
    `      <Attribute Name="depthMm" AttributeDataType="xs:double"><Value>${shell.depthMm}</Value></Attribute>`,
    `      <Attribute Name="ceilingHeightMm" AttributeDataType="xs:double"><Value>${shell.ceilingHeightMm}</Value></Attribute>`,
    `      <Attribute Name="aisleWidthMm" AttributeDataType="xs:double"><Value>${shell.aisleWidthMm}</Value></Attribute>`,
    `      <Attribute Name="maxPowerKw" AttributeDataType="xs:double"><Value>${shell.maxPowerKw}</Value></Attribute>`,
    `      <Attribute Name="totalPowerKw" AttributeDataType="xs:double"><Value>${layout.totalPowerKw}</Value></Attribute>`,
    `      <Attribute Name="totalFlowDistanceMm" AttributeDataType="xs:double"><Value>${layout.totalFlowDistanceMm}</Value></Attribute>`,
    `      <InternalElement Name="Stations" ID="${escapeXml(nextId("stations-group"))}">`,
  ];

  for (const st of stations) {
    lines.push(
      `        <InternalElement Name="${escapeXml(st.instanceId)}" ID="${escapeXml(nextId("station"))}">`,
      xmlAttr("stationId", st.stationId, "xs:string"),
      xmlAttr("label", st.label, "xs:string"),
      xmlAttr("umpKind", st.umpKind, "xs:string"),
      xmlAttr("machinePackage", st.machinePackage, "xs:string"),
      xmlAttr("positionXMm", st.positionMm[0], "xs:double"),
      xmlAttr("positionYMm", st.positionMm[1], "xs:double"),
      xmlAttr("positionZMm", st.positionMm[2], "xs:double"),
      xmlAttr("widthMm", st.footprint.widthMm, "xs:double"),
      xmlAttr("depthMm", st.footprint.depthMm, "xs:double"),
      xmlAttr("heightMm", st.footprint.heightMm, "xs:double"),
      xmlAttr("powerKw", st.footprint.powerKw, "xs:double"),
    );
    if (st.footprint.urdfAssetUri !== undefined) {
      lines.push(xmlAttr("urdfAssetUri", st.footprint.urdfAssetUri, "xs:string"));
    }
    lines.push(`        </InternalElement>`);
  }

  lines.push(
    `      </InternalElement>`,
    `      <InternalElement Name="Robots" ID="${escapeXml(nextId("robots-group"))}">`,
  );

  for (const robot of robots) {
    lines.push(
      `        <InternalElement Name="${escapeXml(robot.robotId)}" ID="${escapeXml(nextId("robot"))}">`,
      xmlAttr("urdfPackage", robot.urdfPackage, "xs:string"),
      xmlAttr("reachRadiusMm", robot.reachRadiusMm, "xs:double"),
      xmlAttr("positionXMm", robot.positionMm[0], "xs:double"),
      xmlAttr("positionYMm", robot.positionMm[1], "xs:double"),
      xmlAttr("positionZMm", robot.positionMm[2], "xs:double"),
      xmlAttr("servedStationIds", robot.servedStationIds.join(","), "xs:string"),
      `        </InternalElement>`,
    );
  }

  lines.push(
    `      </InternalElement>`,
    `      <InternalElement Name="Buffers" ID="${escapeXml(nextId("buffers-group"))}">`,
  );

  for (const buf of buffers) {
    lines.push(
      `        <InternalElement Name="${escapeXml(buf.bufferId)}" ID="${escapeXml(nextId("buffer"))}">`,
      xmlAttr("capacity", buf.capacity, "xs:integer"),
      xmlAttr("widthMm", buf.widthMm, "xs:double"),
      xmlAttr("depthMm", buf.depthMm, "xs:double"),
      xmlAttr("upstreamStationId", buf.upstreamStationId, "xs:string"),
      xmlAttr("downstreamStationId", buf.downstreamStationId, "xs:string"),
      xmlAttr("positionXMm", buf.positionMm[0], "xs:double"),
      xmlAttr("positionYMm", buf.positionMm[1], "xs:double"),
      xmlAttr("positionZMm", buf.positionMm[2], "xs:double"),
      `        </InternalElement>`,
    );
  }

  lines.push(
    `      </InternalElement>`,
    `      <InternalElement Name="AgvPaths" ID="${escapeXml(nextId("agv-group"))}">`,
  );

  for (const edge of agvPaths) {
    lines.push(
      `        <InternalElement Name="${escapeXml(edge.edgeId)}" ID="${escapeXml(nextId("agv"))}">`,
      xmlAttr("fromId", edge.fromId, "xs:string"),
      xmlAttr("toId", edge.toId, "xs:string"),
      xmlAttr("lengthMm", edge.lengthMm, "xs:double"),
      xmlAttr("partsPerHour", edge.partsPerHour, "xs:double"),
      `        </InternalElement>`,
    );
  }

  lines.push(`      </InternalElement>`, `    </InternalElement>`, `  </InstanceHierarchy>`, `</CAEXFile>`, ``);

  return lines.join("\n");
}
