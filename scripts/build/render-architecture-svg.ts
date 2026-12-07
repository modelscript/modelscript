// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Text-based Architecture Diagram Generator
 *
 * Renders light and dark SVG architecture diagrams for the root README.md
 * using a clean academic publication palette (rose/plum, peach/terracotta,
 * stone/sand) with numbered pipeline steps and a feedback loop.
 *
 * Usage:
 *   npx tsx scripts/build/render-architecture-svg.ts
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

interface ThemePalette {
  bg: string;
  frameBg: string;
  frameStroke: string;
  dashedStroke: string;
  titleText: string;
  bodyText: string;
  mutedText: string;
  roseFill: string;
  roseInnerFill: string;
  roseStroke: string;
  roseTitle: string;
  peachFill: string;
  peachStroke: string;
  peachTitle: string;
  stoneFill: string;
  stoneStroke: string;
  stoneTitle: string;
  badgeFill: string;
  badgeText: string;
  arrowPrimary: string;
  arrowOutput: string;
  arrowFeedback: string;
  chipFill: string;
}

const LIGHT_THEME: ThemePalette = {
  bg: "#FFFFFF",
  frameBg: "#FFFFFF",
  frameStroke: "#5A5558",
  dashedStroke: "#9A8C8E",
  titleText: "#1F1A1C",
  bodyText: "#3A3234",
  mutedText: "#5F5558",
  roseFill: "#F9E6EC",
  roseInnerFill: "#FDF4F7",
  roseStroke: "#9B4D6B",
  roseTitle: "#6B2742",
  peachFill: "#FDECE2",
  peachStroke: "#C96A3B",
  peachTitle: "#8C3D18",
  stoneFill: "#F5F0EE",
  stoneStroke: "#8A7F7D",
  stoneTitle: "#2F2729",
  badgeFill: "#4A2B38",
  badgeText: "#FFFFFF",
  arrowPrimary: "#8C3B5A",
  arrowOutput: "#C96A3B",
  arrowFeedback: "#6B5B63",
  chipFill: "#8C3B5A",
};

const DARK_THEME: ThemePalette = {
  bg: "#0D1117",
  frameBg: "#161B22",
  frameStroke: "#484F58",
  dashedStroke: "#6E7681",
  titleText: "#F0F6FC",
  bodyText: "#E6EDF3",
  mutedText: "#9EA7B3",
  roseFill: "#2D1922",
  roseInnerFill: "#211219",
  roseStroke: "#C96B8C",
  roseTitle: "#F7C6D6",
  peachFill: "#2E1D15",
  peachStroke: "#E08657",
  peachTitle: "#FAD4BE",
  stoneFill: "#1C2128",
  stoneStroke: "#6E7681",
  stoneTitle: "#E6EDF3",
  badgeFill: "#D27798",
  badgeText: "#0D1117",
  arrowPrimary: "#D27798",
  arrowOutput: "#E08657",
  arrowFeedback: "#9E8C95",
  chipFill: "#D27798",
};

function escapeXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function stepBadge(cx: number, cy: number, num: string, p: ThemePalette): string {
  return [
    `<circle cx="${cx}" cy="${cy}" r="10.5" fill="${p.badgeFill}" />`,
    `<text x="${cx}" y="${cy + 3.8}" text-anchor="middle" font-size="11" font-weight="700" fill="${p.badgeText}">${num}</text>`,
  ].join("\n    ");
}

function chipIcon(x: number, y: number, color: string): string {
  return [
    `<g transform="translate(${x}, ${y})" stroke="${color}" stroke-width="1.3" fill="none">`,
    `  <rect x="4" y="4" width="14" height="14" rx="2.5" fill="${color}" fill-opacity="0.16" />`,
    `  <rect x="8" y="8" width="6" height="6" rx="1" fill="${color}" />`,
    `  <line x1="8" y1="1" x2="8" y2="4" /><line x1="14" y1="1" x2="14" y2="4" />`,
    `  <line x1="8" y1="18" x2="8" y2="21" /><line x1="14" y1="18" x2="14" y2="21" />`,
    `  <line x1="1" y1="8" x2="4" y2="8" /><line x1="1" y1="14" x2="4" y2="14" />`,
    `  <line x1="18" y1="8" x2="21" y2="8" /><line x1="18" y1="14" x2="21" y2="14" />`,
    `</g>`,
  ].join("\n    ");
}

function parserBarsIcon(x: number, y: number, p: ThemePalette): string {
  return [
    `<g transform="translate(${x}, ${y})">`,
    `  <rect x="0" y="10" width="4" height="12" rx="1" fill="${p.roseStroke}" />`,
    `  <rect x="6" y="4" width="4" height="18" rx="1" fill="${p.roseTitle}" />`,
    `  <rect x="12" y="8" width="4" height="14" rx="1" fill="${p.roseStroke}" />`,
    `  <rect x="18" y="1" width="4" height="21" rx="1" fill="${p.roseTitle}" />`,
    `</g>`,
  ].join("\n    ");
}

function renderArchitectureSvg(p: ThemePalette, mode: "light" | "dark"): string {
  const inputLabels = [
    "SysML v2 / ReqIF",
    "Modelica / Simulink",
    "STEP / IFC / USD",
    "KiCad / Verilog / SPICE",
    "PSCAD / PSS/E",
    "Aspen / RELAP5 / OLGA",
    "URDF / JSBSim / Adams",
    "SBML / C / Fortran",
  ];

  const inputBoxes = inputLabels
    .map((label, idx) => {
      const y = 80 + idx * 47;
      const cy = y + 19;
      return [
        `<rect x="34" y="${y}" width="136" height="38" rx="6" fill="${p.stoneFill}" stroke="${p.stoneStroke}" stroke-width="1.2" />`,
        `<text x="102" y="${y + 23}" text-anchor="middle" font-size="11" font-weight="600" fill="${p.stoneTitle}">${escapeXml(label)}</text>`,
        `<line x1="170" y1="${cy}" x2="188" y2="${cy}" stroke="${p.arrowPrimary}" stroke-width="1.5" />`,
      ].join("\n    ");
    })
    .join("\n    ");

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1240 540" width="1240" height="540" role="img" aria-label="ModelScript Architecture Diagram (${mode} theme)">
  <defs>
    <style>
      text {
        font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      }
    </style>
    <marker id="arrow-primary-${mode}" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
      <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="${p.arrowPrimary}" />
    </marker>
    <marker id="arrow-output-${mode}" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
      <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="${p.arrowOutput}" />
    </marker>
    <marker id="arrow-feedback-${mode}" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
      <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="${p.arrowFeedback}" />
    </marker>
  </defs>

  <!-- Canvas Background -->
  <rect x="0" y="0" width="1240" height="540" rx="10" fill="${p.bg}" />

  <!-- Left Outer Frame: Polyglot Compilation, Ontology & Verification Kernel -->
  <rect x="16" y="16" width="638" height="468" rx="12" fill="${p.frameBg}" stroke="${p.frameStroke}" stroke-width="1.3" />
  ${chipIcon(80, 27, p.chipFill)}
  <text x="356" y="42" text-anchor="middle" font-size="13.8" font-weight="700" fill="${p.titleText}">Polyglot Compilation, Ontology &amp; Verification Kernel (WASM · Zero-GC)</text>

  <!-- Right Outer Frame: Execution Kernels, Hardware, Physical AI & Surfaces -->
  <rect x="716" y="16" width="508" height="468" rx="12" fill="${p.frameBg}" stroke="${p.frameStroke}" stroke-width="1.3" />
  ${chipIcon(764, 27, p.chipFill)}
  <text x="978" y="42" text-anchor="middle" font-size="13.8" font-weight="700" fill="${p.titleText}">Execution Kernels, Hardware, Physical AI &amp; Surfaces</text>

  <!-- Far-left Polyglot Inputs Stack -->
  <text x="102" y="68" text-anchor="middle" font-size="10.5" font-weight="600" fill="${p.mutedText}">Polyglot Engineering Formats</text>
  <rect x="26" y="72" width="152" height="386" rx="8" fill="none" stroke="${p.dashedStroke}" stroke-width="1.1" stroke-dasharray="4,3" />
  ${inputBoxes}
  <!-- Collector Bus from Inputs to Parser -->
  <line x1="188" y1="99" x2="188" y2="428" stroke="${p.arrowPrimary}" stroke-width="1.5" />
  <path d="M 188 106 L 232 106" fill="none" stroke="${p.arrowPrimary}" stroke-width="1.7" marker-end="url(#arrow-primary-${mode})" />
  ${stepBadge(210, 106, "1", p)}

  <!-- Module 1: WASM GLR Parsers & Merkle CST -->
  <rect x="236" y="74" width="400" height="64" rx="8" fill="${p.roseFill}" stroke="${p.roseStroke}" stroke-width="1.35" />
  ${parserBarsIcon(254, 95, p)}
  <text x="290" y="101" font-size="13.5" font-weight="700" fill="${p.roseTitle}">WASM GLR Parsers &amp; 64-bit Merkle CST</text>
  <text x="290" y="121" font-size="11" fill="${p.bodyText}">Incremental re-parse · Static domain linters</text>

  <!-- Step 2: Parser -> Salsa & Ontology -->
  <line x1="436" y1="138" x2="436" y2="162" stroke="${p.arrowPrimary}" stroke-width="1.7" marker-end="url(#arrow-primary-${mode})" />
  ${stepBadge(455, 150, "2", p)}

  <!-- Module 2: Salsa Query Engine, Stdlibs & Ontology Store -->
  <rect x="236" y="166" width="400" height="82" rx="8" fill="${p.roseFill}" stroke="${p.roseStroke}" stroke-width="1.35" />
  <text x="436" y="185" text-anchor="middle" font-size="13" font-weight="700" fill="${p.roseTitle}">Salsa Query Engine, Stdlibs &amp; Ontology Store</text>
  <rect x="248" y="194" width="182" height="44" rx="6" fill="${p.roseInnerFill}" stroke="${p.roseStroke}" stroke-width="1.1" />
  <text x="339" y="213" text-anchor="middle" font-size="11" font-weight="600" fill="${p.roseTitle}">Salsa &amp; Clean-Room Stdlibs</text>
  <text x="339" y="229" text-anchor="middle" font-size="10" fill="${p.mutedText}">Workspace Symbol Index</text>

  <rect x="442" y="194" width="182" height="44" rx="6" fill="${p.roseInnerFill}" stroke="${p.roseStroke}" stroke-width="1.1" />
  <text x="533" y="213" text-anchor="middle" font-size="11" font-weight="600" fill="${p.roseTitle}">OWL 2 / BFO Ontology</text>
  <text x="533" y="229" text-anchor="middle" font-size="10" fill="${p.mutedText}">SHACL · SWRL · SPARQL</text>

  <!-- Step 3: Salsa -> TGG & Theory Coordinator -->
  <line x1="436" y1="248" x2="436" y2="272" stroke="${p.arrowPrimary}" stroke-width="1.7" marker-end="url(#arrow-primary-${mode})" />
  ${stepBadge(455, 260, "3", p)}

  <!-- Module 3: TGG & Semantic Theory Coordinator -->
  <rect x="236" y="276" width="400" height="88" rx="8" fill="${p.roseFill}" stroke="${p.roseStroke}" stroke-width="1.35" />
  <text x="436" y="296" text-anchor="middle" font-size="13" font-weight="700" fill="${p.roseTitle}">TGG Sync &amp; Semantic Theory Coordinator</text>
  <rect x="248" y="306" width="178" height="46" rx="6" fill="${p.roseInnerFill}" stroke="${p.roseStroke}" stroke-width="1.1" />
  <text x="337" y="326" text-anchor="middle" font-size="11.5" font-weight="600" fill="${p.roseTitle}">Polyglot DPO TGGs</text>
  <text x="337" y="342" text-anchor="middle" font-size="10" fill="${p.mutedText}">Critical Pair Analysis</text>

  <rect x="438" y="306" width="186" height="46" rx="6" fill="${p.roseInnerFill}" stroke="${p.roseStroke}" stroke-width="1.1" />
  <text x="531" y="326" text-anchor="middle" font-size="11.5" font-weight="600" fill="${p.roseTitle}">Nelson-Oppen + CDCL(T)</text>
  <text x="531" y="342" text-anchor="middle" font-size="10" fill="${p.mutedText}">Domain Theory Oracles</text>

  <!-- Center Zero-GC SoA Bridge -->
  <path d="M 636 212 L 646 212" fill="none" stroke="${p.arrowPrimary}" stroke-width="1.7" />
  <rect x="646" y="184" width="78" height="56" rx="8" fill="${p.stoneFill}" stroke="${p.frameStroke}" stroke-width="1.3" />
  <text x="685" y="208" text-anchor="middle" font-size="11" font-weight="700" fill="${p.stoneTitle}">SoA Bridge</text>
  <text x="685" y="225" text-anchor="middle" font-size="9.5" fill="${p.mutedText}">Zero-GC IR</text>

  <!-- Step 4: Bridge -> Execution & Geometry Kernels -->
  <path d="M 724 212 L 749 212 L 749 123 L 758 123" fill="none" stroke="${p.arrowPrimary}" stroke-width="1.7" marker-end="url(#arrow-primary-${mode})" />
  <path d="M 749 212 L 749 372 L 758 372" fill="none" stroke="${p.arrowPrimary}" stroke-width="1.7" marker-end="url(#arrow-primary-${mode})" />
  <line x1="749" y1="298" x2="758" y2="298" stroke="${p.arrowPrimary}" stroke-width="1.7" marker-end="url(#arrow-primary-${mode})" />
  ${stepBadge(749, 166, "4", p)}

  <!-- Right Frame: Dashed Execution & Geometry Kernels Sub-Container -->
  <rect x="736" y="62" width="224" height="350" rx="8" fill="none" stroke="${p.dashedStroke}" stroke-width="1.2" stroke-dasharray="5,4" />
  <text x="848" y="80" text-anchor="middle" font-size="12" font-weight="700" fill="${p.titleText}">Execution &amp; Geometry Kernels</text>

  <rect x="762" y="92" width="186" height="62" rx="7" fill="${p.peachFill}" stroke="${p.peachStroke}" stroke-width="1.35" />
  <text x="855" y="116" text-anchor="middle" font-size="12.5" font-weight="700" fill="${p.peachTitle}">DAEBuilder &amp; BLT</text>
  <text x="855" y="135" text-anchor="middle" font-size="10" fill="${p.bodyText}">Pantelides · Fold · Alias elim</text>

  <line x1="855" y1="154" x2="855" y2="170" stroke="${p.arrowOutput}" stroke-width="1.7" marker-end="url(#arrow-output-${mode})" />

  <rect x="762" y="174" width="186" height="72" rx="7" fill="${p.peachFill}" stroke="${p.peachStroke}" stroke-width="1.35" />
  <text x="855" y="196" text-anchor="middle" font-size="12" font-weight="700" fill="${p.peachTitle}">SUNDIALS, WebGPU &amp; HPC</text>
  <text x="855" y="214" text-anchor="middle" font-size="10" fill="${p.bodyText}">CVODE/IDA · wasm2c · CUDA/HIP</text>
  <text x="855" y="230" text-anchor="middle" font-size="10" fill="${p.mutedText}">Batched GPU · Slurm Workers</text>

  <rect x="762" y="264" width="186" height="68" rx="7" fill="${p.peachFill}" stroke="${p.peachStroke}" stroke-width="1.35" />
  <text x="855" y="286" text-anchor="middle" font-size="12" font-weight="700" fill="${p.peachTitle}">B-Rep CAD, EDA &amp; CAM</text>
  <text x="855" y="304" text-anchor="middle" font-size="10" fill="${p.bodyText}">OpenCascade · GD&amp;T · DRC/LVS</text>
  <text x="855" y="320" text-anchor="middle" font-size="10" fill="${p.mutedText}">STA · CAPP · G-code Synthesis</text>

  <rect x="762" y="346" width="186" height="52" rx="7" fill="${p.peachFill}" stroke="${p.peachStroke}" stroke-width="1.35" />
  <text x="855" y="367" text-anchor="middle" font-size="12" font-weight="700" fill="${p.peachTitle}">Cognitive SCADA &amp; Twin</text>
  <text x="855" y="384" text-anchor="middle" font-size="10" fill="${p.bodyText}">ISA-95 UNS · Safety Shield</text>

  <!-- Right Column: Output Targets (Steps 5, 6, 7, 8) -->
  <!-- Target 5: Hardware & Compliance -->
  <path d="M 948 118 L 992 102" fill="none" stroke="${p.arrowOutput}" stroke-width="1.7" marker-end="url(#arrow-output-${mode})" />
  ${stepBadge(970, 110, "5", p)}
  <rect x="996" y="66" width="204" height="72" rx="7" fill="${p.peachFill}" stroke="${p.peachStroke}" stroke-width="1.35" />
  <text x="1098" y="90" text-anchor="middle" font-size="12" font-weight="700" fill="${p.peachTitle}">Hardware &amp; Compliance</text>
  <text x="1098" y="108" text-anchor="middle" font-size="10" fill="${p.bodyText}">FMI 2.0/3.0 · SSP · C99 HIL</text>
  <text x="1098" y="123" text-anchor="middle" font-size="10" fill="${p.mutedText}">DHF · SARIF · RSAW</text>

  <!-- Target 6: Physical AI & RLVR -->
  <line x1="948" y1="206" x2="992" y2="190" stroke="${p.arrowOutput}" stroke-width="1.7" marker-end="url(#arrow-output-${mode})" />
  ${stepBadge(970, 198, "6", p)}
  <rect x="996" y="154" width="204" height="72" rx="7" fill="${p.peachFill}" stroke="${p.peachStroke}" stroke-width="1.35" />
  <text x="1098" y="178" text-anchor="middle" font-size="12" font-weight="700" fill="${p.peachTitle}">Physical AI &amp; RLVR</text>
  <text x="1098" y="196" text-anchor="middle" font-size="10" fill="${p.bodyText}">Verifiable RLVR · Zonotope</text>
  <text x="1098" y="211" text-anchor="middle" font-size="10" fill="${p.mutedText}">Croissant Shards · WebGPU SLMs</text>

  <!-- Target 7: Studio, Canvas & WebXR -->
  <path d="M 948 292 L 992 278" fill="none" stroke="${p.arrowPrimary}" stroke-width="1.7" marker-end="url(#arrow-primary-${mode})" />
  ${stepBadge(970, 285, "7", p)}
  <rect x="996" y="242" width="204" height="72" rx="7" fill="${p.stoneFill}" stroke="${p.stoneStroke}" stroke-width="1.35" />
  <text x="1098" y="266" text-anchor="middle" font-size="12" font-weight="700" fill="${p.stoneTitle}">Studio, Canvas &amp; WebXR</text>
  <text x="1098" y="284" text-anchor="middle" font-size="10" fill="${p.bodyText}">VS Code Web · Diagrams · Canvas</text>
  <text x="1098" y="299" text-anchor="middle" font-size="10" fill="${p.mutedText}">3D WebGL · WebXR · LSP</text>

  <!-- Target 8: APIs, Federation & Enclave -->
  <path d="M 948 372 L 992 366" fill="none" stroke="${p.arrowPrimary}" stroke-width="1.7" marker-end="url(#arrow-primary-${mode})" />
  ${stepBadge(970, 369, "8", p)}
  <rect x="996" y="330" width="204" height="72" rx="7" fill="${p.stoneFill}" stroke="${p.stoneStroke}" stroke-width="1.35" />
  <text x="1098" y="354" text-anchor="middle" font-size="12" font-weight="700" fill="${p.stoneTitle}">APIs, Federation &amp; Enclave</text>
  <text x="1098" y="372" text-anchor="middle" font-size="10" fill="${p.bodyText}">MCP · OSLC · GraphQL · Git</text>
  <text x="1098" y="387" text-anchor="middle" font-size="10" fill="${p.mutedText}">ActivityPub · Air-Gapped RBAC</text>

  <!-- Dashed Feedback Loop: Execution/RLVR -> Theory Coordinator -->
  <path d="M 1200 190 L 1212 190 L 1212 456 L 436 456 L 436 368" fill="none" stroke="${p.arrowFeedback}" stroke-width="1.5" stroke-dasharray="5,4" marker-end="url(#arrow-feedback-${mode})" />
  <path d="M 855 398 L 855 456" fill="none" stroke="${p.arrowFeedback}" stroke-width="1.5" stroke-dasharray="5,4" />
  <text x="1034" y="445" text-anchor="middle" font-size="10.2" font-weight="600" fill="${p.mutedText}">Counterexamples, zonotopes &amp; RLVR rewards (zero-copy)</text>

  <!-- Bottom Legend Bar -->
  <g transform="translate(36, 502)">
    <line x1="0" y1="12" x2="36" y2="12" stroke="${p.arrowPrimary}" stroke-width="2" marker-end="url(#arrow-primary-${mode})" />
    <text x="44" y="16" font-size="11.5" fill="${p.bodyText}">IR / DAE flow</text>

    <line x1="154" y1="12" x2="190" y2="12" stroke="${p.arrowFeedback}" stroke-width="1.8" stroke-dasharray="4,3" marker-end="url(#arrow-feedback-${mode})" />
    <text x="198" y="16" font-size="11.5" fill="${p.bodyText}">Formal / RLVR feedback</text>

    <line x1="366" y1="12" x2="402" y2="12" stroke="${p.arrowOutput}" stroke-width="2" marker-end="url(#arrow-output-${mode})" />
    <text x="410" y="16" font-size="11.5" fill="${p.bodyText}">Solver / hardware output</text>

    <rect x="582" y="4" width="16" height="16" rx="3" fill="${p.roseFill}" stroke="${p.roseStroke}" stroke-width="1.2" />
    <text x="606" y="16" font-size="11.5" fill="${p.bodyText}">Compiler &amp; Verification</text>

    <rect x="774" y="4" width="16" height="16" rx="3" fill="${p.peachFill}" stroke="${p.peachStroke}" stroke-width="1.2" />
    <text x="798" y="16" font-size="11.5" fill="${p.bodyText}">Execution &amp; Geometry Kernels</text>

    <rect x="1008" y="4" width="16" height="16" rx="3" fill="${p.stoneFill}" stroke="${p.stoneStroke}" stroke-width="1.2" />
    <text x="1032" y="16" font-size="11.5" fill="${p.bodyText}">Inputs &amp; Surfaces</text>
  </g>
</svg>
`;
}

function main(): void {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptDir, "..", "..");
  const outDir = path.join(repoRoot, "apps", "docs", "docs", "public");

  fs.mkdirSync(outDir, { recursive: true });

  const lightPath = path.join(outDir, "architecture-light.svg");
  const darkPath = path.join(outDir, "architecture-dark.svg");

  fs.writeFileSync(lightPath, renderArchitectureSvg(LIGHT_THEME, "light"), "utf8");
  fs.writeFileSync(darkPath, renderArchitectureSvg(DARK_THEME, "dark"), "utf8");

  console.log(`Generated ${path.relative(repoRoot, lightPath)}`);
  console.log(`Generated ${path.relative(repoRoot, darkPath)}`);
}

main();
