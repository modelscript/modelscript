// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Native PSCAD `.pscx` / `.pslx` / `.pswx` XML Writer ("Beyond PSCAD Silos").
 *
 * Serializes `PscxProject` and `PswxWorkspace` structures into authentic PSCAD v4/v5 XML
 * (`UserCmpDefn`, `GraphFrame`, `WireOrthogonal`, `orient="0..7"`, `disable="true"`,
 * `<Bus>`, `<Sticky>`, `<Line classid="Divider">`, `<Frame classid="GraphFrame">`,
 * definition `<svg>` / `<graphics>` / `<Port>` / `<form>` / `<script>`, and preserved raw XML)
 * so projects round-trip cleanly through `parsePscx` and `parsePswx`.
 */

import type {
  PscadGraphFrame,
  PscxBus,
  PscxComponent,
  PscxDefinitionGraphic,
  PscxLine,
  PscxModule,
  PscxPort,
  PscxProject,
  PscxSticky,
  PscxWire,
  PswxWorkspace,
} from "../types.js";

function escapeXmlAttr(value: string | undefined): string {
  return (value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function escapeXmlText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function encodeOrient(rotation?: number, mirror?: boolean): number | undefined {
  if (rotation === undefined && !mirror) return undefined;
  const steps = Math.round(((((rotation ?? 0) % 360) + 360) % 360) / 90) % 4;
  return (mirror ? 4 : 0) + steps;
}

function serializePort(port: PscxPort, indent: string): string {
  const dim = port.dimension || 1;
  const elecType = port.kind === "electrical" ? "1" : "0";
  const mode = port.kind === "electrical" ? "3" : "0";
  return [
    `${indent}<Port x="${port.position.x}" y="${port.position.y}" name="${escapeXmlAttr(port.name)}" kind="${escapeXmlAttr(port.kind)}" dim="${dim}">`,
    `${indent}  <paramlist>`,
    `${indent}    <param name="Name" value="${escapeXmlAttr(port.name)}" />`,
    `${indent}    <param name="Dim" value="${dim}" />`,
    `${indent}    <param name="ElecType" value="${elecType}" />`,
    `${indent}    <param name="Mode" value="${mode}" />`,
    `${indent}  </paramlist>`,
    `${indent}</Port>`,
  ].join("\n");
}

function serializeComponent(comp: PscxComponent): string {
  const nameAttr = comp.instanceName ? ` name="${escapeXmlAttr(comp.instanceName)}"` : "";
  const wAttr = comp.width !== undefined ? ` w="${comp.width}"` : "";
  const hAttr = comp.height !== undefined ? ` h="${comp.height}"` : "";
  const zAttr = comp.z !== undefined && comp.z !== 0 ? ` z="${comp.z}"` : "";
  const orientVal = encodeOrient(comp.rotation, comp.mirror);
  const orientAttr = orientVal !== undefined ? ` orient="${orientVal}"` : "";
  const disAttr = comp.disabled ? ` disable="true"` : "";
  const inlinePorts = comp.ports.filter((p) => (!p.id.endsWith(`_${p.name}`) ? false : true));
  // Emit inline <port> only if custom per-instance ports aren't implied or if component has params/ports
  const params = Object.entries(comp.parameters);
  if (params.length === 0 && inlinePorts.length === 0) {
    return `      <User classid="UserCmp" id="${escapeXmlAttr(comp.id)}" defn="${escapeXmlAttr(comp.definitionName)}" x="${comp.position.x}" y="${comp.position.y}"${nameAttr}${wAttr}${hAttr}${zAttr}${orientAttr}${disAttr} />`;
  }
  const children: string[] = [];
  if (params.length > 0) {
    children.push(`        <paramlist>`);
    for (const [k, v] of params) {
      children.push(`          <param name="${escapeXmlAttr(k)}" value="${escapeXmlAttr(String(v))}" />`);
    }
    children.push(`        </paramlist>`);
  }
  for (const p of comp.ports) {
    children.push(
      `        <port name="${escapeXmlAttr(p.name)}" pos="[${p.position.x}, ${p.position.y}]" kind="${escapeXmlAttr(p.kind)}" dim="${p.dimension}" />`,
    );
  }
  return [
    `      <User classid="UserCmp" id="${escapeXmlAttr(comp.id)}" defn="${escapeXmlAttr(comp.definitionName)}" x="${comp.position.x}" y="${comp.position.y}"${nameAttr}${wAttr}${hAttr}${zAttr}${orientAttr}${disAttr}>`,
    ...children,
    `      </User>`,
  ].join("\n");
}

function serializeBus(bus: PscxBus): string {
  const kvAttr = bus.voltageBaseKv !== undefined ? ` vbase="${bus.voltageBaseKv}"` : "";
  const lenAttr = bus.length !== undefined ? ` length="${bus.length}"` : "";
  const verts =
    bus.vertices && bus.vertices.length >= 2
      ? bus.vertices.map((v) => `        <vertex x="${v.x - bus.position.x}" y="${v.y - bus.position.y}" />`)
      : [];
  const header = `      <Bus id="${escapeXmlAttr(bus.id)}" name="${escapeXmlAttr(bus.name)}" x="${bus.position.x}" y="${bus.position.y}" phases="${bus.phaseCount}"${lenAttr}${kvAttr}`;
  if (verts.length === 0) {
    return `${header} />`;
  }
  return [`${header}>`, ...verts, `      </Bus>`].join("\n");
}

function serializeWire(wire: PscxWire): string {
  const verts = wire.vertices.map((p) => `        <vertex x="${p.x}" y="${p.y}" />`).join("\n");
  return [
    `      <Wire classid="WireOrthogonal" id="${escapeXmlAttr(wire.id)}" x="0" y="0">`,
    verts,
    `      </Wire>`,
  ].join("\n");
}

function serializeSticky(sticky: PscxSticky): string {
  const safeText = sticky.text.includes("]]>") ? escapeXmlText(sticky.text) : `<![CDATA[${sticky.text}]]>`;
  return `      <Sticky id="${escapeXmlAttr(sticky.id)}" x="${sticky.position.x}" y="${sticky.position.y}" w="${sticky.width}" h="${sticky.height}">${safeText}</Sticky>`;
}

function serializeLine(line: PscxLine): string {
  const w = line.x2 - line.x1;
  const h = line.y2 - line.y1;
  const colorAttr = line.color ? ` color="${escapeXmlAttr(line.color)}"` : "";
  return `      <Line classid="${escapeXmlAttr(line.classId || "Divider")}" id="${escapeXmlAttr(line.id)}" x="${line.x1}" y="${line.y1}" w="${w}" h="${h}"${colorAttr} />`;
}

function serializeGraphFrame(frame: PscadGraphFrame): string {
  const posAttrs = frame.position !== undefined ? ` x="${frame.position.x}" y="${frame.position.y}"` : "";
  const sizeAttrs =
    frame.width !== undefined && frame.height !== undefined ? ` w="${frame.width}" h="${frame.height}"` : "";
  const kindClass =
    frame.kind === "xy"
      ? "XYPlot"
      : frame.kind === "poly"
        ? "PolyGraph"
        : frame.kind === "overlay"
          ? "OverlayGraph"
          : "Graph";
  const graphLines: string[] = [
    `      <Frame classid="GraphFrame" id="${escapeXmlAttr(frame.id)}" name="${escapeXmlAttr(frame.title)}"${posAttrs}${sizeAttrs}>`,
    `        <Graph classid="${kindClass}" id="${escapeXmlAttr(frame.id)}_g">`,
    `          <paramlist>`,
    `            <param name="title" value="${escapeXmlAttr(frame.title)}" />`,
  ];
  if (frame.min !== undefined) {
    graphLines.push(`            <param name="ymin" value="${frame.min}" />`);
  }
  if (frame.max !== undefined) {
    graphLines.push(`            <param name="ymax" value="${frame.max}" />`);
  }
  if (frame.xLabel) {
    graphLines.push(`            <param name="xlabel" value="${escapeXmlAttr(frame.xLabel)}" />`);
  }
  graphLines.push(`          </paramlist>`);
  for (let i = 0; i < frame.curves.length; i++) {
    const c = frame.curves[i]!;
    const cname = frame.curveNames?.[i] ?? c;
    graphLines.push(`          <Curve link="${escapeXmlAttr(c)}" name="${escapeXmlAttr(cname)}" />`);
  }
  graphLines.push(`        </Graph>`);
  graphLines.push(`      </Frame>`);
  return graphLines.join("\n");
}

function serializeDefinitionContent(def: PscxDefinitionGraphic, indent = "    "): string[] {
  const lines: string[] = [];
  if (def.description) {
    lines.push(`${indent}<paramlist name="Description">`);
    lines.push(`${indent}  <param name="Description" value="${escapeXmlAttr(def.description)}" />`);
    lines.push(`${indent}</paramlist>`);
  }
  if (def.svgXml) {
    lines.push(`${indent}${def.svgXml}`);
  }
  if (def.graphicsXml) {
    lines.push(`${indent}${def.graphicsXml}`);
  } else if (def.ports && def.ports.length > 0) {
    lines.push(`${indent}<graphics>`);
    for (const port of def.ports) {
      lines.push(serializePort(port, `${indent}  `));
    }
    lines.push(`${indent}</graphics>`);
  }
  if (def.formXml) {
    lines.push(`${indent}${def.formXml}`);
  }
  if (def.scriptSegments && def.scriptSegments.size > 0) {
    lines.push(`${indent}<script>`);
    for (const seg of def.scriptSegments.values()) {
      const idAttr = seg.id ? ` id="${escapeXmlAttr(seg.id)}"` : "";
      const clsAttr = seg.classid ? ` classid="${escapeXmlAttr(seg.classid)}"` : "";
      const body = seg.content.includes("]]>") ? escapeXmlText(seg.content) : `<![CDATA[${seg.content}]]>`;
      lines.push(`${indent}  <segment name="${escapeXmlAttr(seg.name)}"${idAttr}${clsAttr}>${body}</segment>`);
    }
    lines.push(`${indent}</script>`);
  }
  if (def.rawExtraXml) {
    for (const raw of def.rawExtraXml) {
      lines.push(`${indent}${raw}`);
    }
  }
  return lines;
}

function serializeModule(mod: PscxModule, def?: PscxDefinitionGraphic, isSubModule = false): string {
  const classId = def?.classId || "UserCmpDefn";
  const typeAttr = isSubModule ? ` type="module"` : "";
  const lines: string[] = [
    `  <Definition classid="${escapeXmlAttr(classId)}" name="${escapeXmlAttr(mod.name)}" id="${escapeXmlAttr(mod.id)}"${typeAttr}>`,
  ];

  if (def) {
    lines.push(...serializeDefinitionContent(def, "    "));
  } else if (mod.description) {
    lines.push(`    <paramlist name="Description">`);
    lines.push(`      <param name="Description" value="${escapeXmlAttr(mod.description)}" />`);
    lines.push(`    </paramlist>`);
  }

  lines.push(`    <schematic classid="GraphFrame">`);
  for (const bus of mod.buses) {
    lines.push(serializeBus(bus));
  }
  for (const comp of mod.components) {
    lines.push(serializeComponent(comp));
  }
  for (const wire of mod.wires) {
    lines.push(serializeWire(wire));
  }
  if (mod.stickies) {
    for (const sticky of mod.stickies) {
      lines.push(serializeSticky(sticky));
    }
  }
  if (mod.lines) {
    for (const line of mod.lines) {
      lines.push(serializeLine(line));
    }
  }
  if (mod.graphFrames) {
    for (const gf of mod.graphFrames) {
      lines.push(serializeGraphFrame(gf));
    }
  }
  if (mod.rawExtraXml) {
    for (const raw of mod.rawExtraXml) {
      lines.push(`      ${raw}`);
    }
  }
  lines.push(`    </schematic>`);
  lines.push(`  </Definition>`);
  return lines.join("\n");
}

/**
 * Serializes a `PscxProject` to authentic PSCAD v4/v5 `.pscx` / `.pslx` XML text.
 */
export function serializePscx(project: PscxProject): string {
  const { settings } = project;
  const lines: string[] = [
    `<?xml version="1.0" encoding="utf-8"?>`,
    `<project name="${escapeXmlAttr(project.name)}" version="${escapeXmlAttr(project.version)}" type="${escapeXmlAttr(project.projectType ?? "case")}">`,
    `  <paramlist name="Settings">`,
    `    <param name="time_step" value="${settings.timeStepUs}" />`,
  ];
  if (settings.plotStepUs !== undefined) {
    lines.push(`    <param name="sample_step" value="${settings.plotStepUs}" />`);
  }
  lines.push(`    <param name="time_duration" value="${settings.durationSec}" />`);
  lines.push(`    <param name="StartType" value="${settings.startType === "snapshot" ? 1 : 0}" />`);
  if (settings.snapshotFile) {
    lines.push(`    <param name="startup_filename" value="${escapeXmlAttr(settings.snapshotFile)}" />`);
  }
  lines.push(`    <param name="Frequency" value="${settings.frequencyHz}" />`);
  if (settings.enableCda !== undefined) {
    lines.push(`    <param name="enable_cda" value="${settings.enableCda ? 1 : 0}" />`);
  }
  lines.push(`  </paramlist>`);

  const rawProjJoined = project.rawProjectXml?.join("\n") ?? "";
  if (project.rawProjectXml) {
    for (const raw of project.rawProjectXml) {
      lines.push(`  ${raw}`);
    }
  }
  const missingLibs = project.linkedLibraries.filter((lib) => !rawProjJoined.includes(lib));
  if (missingLibs.length > 0) {
    lines.push(`  <paramlist name="Dependencies">`);
    for (const lib of missingLibs) {
      lines.push(`    <dependency filepath="${escapeXmlAttr(lib)}" />`);
    }
    lines.push(`  </paramlist>`);
  }

  lines.push(`  <definitions>`);
  if (project.rawDefinitionsXml) {
    for (const raw of project.rawDefinitionsXml) {
      lines.push(`  ${raw}`);
    }
  }

  const emittedDefs = new Set<string>();
  if (project.definitions) {
    for (const [defName, def] of project.definitions) {
      if (defName === project.rootModule.name || project.subModules.has(defName)) continue;
      emittedDefs.add(defName);
      const idAttr = def.id ? ` id="${escapeXmlAttr(def.id)}"` : "";
      const cls = def.classId || "UserCmpDefn";
      lines.push(`  <Definition classid="${escapeXmlAttr(cls)}" name="${escapeXmlAttr(def.name)}"${idAttr}>`);
      lines.push(...serializeDefinitionContent(def, "    "));
      lines.push(`  </Definition>`);
    }
  }

  lines.push(serializeModule(project.rootModule, project.definitions?.get(project.rootModule.name), false));

  for (const sub of project.subModules.values()) {
    lines.push(serializeModule(sub, project.definitions?.get(sub.name), true));
  }

  lines.push(`  </definitions>`);
  lines.push(`</project>`);
  return lines.join("\n");
}

/**
 * Serializes a `PswxWorkspace` into PSCAD `.pswx` XML text that round-trips through `parsePswx`.
 */
export function serializePswx(workspace: PswxWorkspace): string {
  const nameAttr = workspace.name ? ` name="${escapeXmlAttr(workspace.name)}"` : "";
  const verAttr = workspace.version ? ` version="${escapeXmlAttr(workspace.version)}"` : "";
  const activeAttr = workspace.activeProject ? ` active="${escapeXmlAttr(workspace.activeProject)}"` : "";
  const lines: string[] = [`<?xml version="1.0" encoding="utf-8"?>`, `<workspace${nameAttr}${verAttr}${activeAttr}>`];
  if (workspace.rawExtraXml) {
    for (const raw of workspace.rawExtraXml) {
      lines.push(`  ${raw}`);
    }
  }
  lines.push(`  <projects>`);
  for (const proj of workspace.projects) {
    const act = proj.active || (workspace.activeProject && proj.name === workspace.activeProject);
    const actAttr = act ? ` active="true"` : "";
    if (!proj.dependencies || proj.dependencies.length === 0) {
      lines.push(
        `    <project type="${escapeXmlAttr(proj.type)}" name="${escapeXmlAttr(proj.name)}" filepath="${escapeXmlAttr(proj.filepath)}"${actAttr} />`,
      );
    } else {
      lines.push(
        `    <project type="${escapeXmlAttr(proj.type)}" name="${escapeXmlAttr(proj.name)}" filepath="${escapeXmlAttr(proj.filepath)}"${actAttr}>`,
      );
      lines.push(`      <dependencies>`);
      for (const dep of proj.dependencies) {
        lines.push(
          `        <dependency name="${escapeXmlAttr(dep.name)}" filepath="${escapeXmlAttr(dep.filepath)}" />`,
        );
      }
      lines.push(`      </dependencies>`);
      lines.push(`    </project>`);
    }
  }
  lines.push(`  </projects>`);
  lines.push(`</workspace>`);
  return lines.join("\n");
}
