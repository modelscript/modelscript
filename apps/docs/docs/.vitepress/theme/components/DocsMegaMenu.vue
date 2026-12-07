<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { isPricingEnabled } from "../data/feature-flags";
import { METRICS } from "../data/metrics";
import NavMegaMenu, { type MegaMenuColumn, type MegaMenuFeature, type MegaMenuFooterLink } from "./NavMegaMenu.vue";

const props = defineProps<{ screenMenu?: boolean }>();

const totalRules = METRICS.lintRulesFormatted;
const totalLangs = METRICS.languages;

const columns: MegaMenuColumn[] = [
  {
    id: "getting-started",
    label: "Guides, Physical AI & Air-Gap",
    items: [
      {
        name: "Introduction",
        tagline: "Clean-room compiler, digital thread & Physical AI stack",
        href: "/guide/introduction",
        icon: "globe",
        accent: "#22d3ee",
      },
      {
        name: "Getting Started",
        tagline: "Build, simulate, and verify your first multi-domain model",
        href: "/guide/getting-started",
        icon: "play",
        accent: "#38bdf8",
      },
      {
        name: "RLVR, Datasets & SLMs",
        tagline: "Verifiable RL rewards, 4-gate datasets & WebGPU SLMs",
        href: "/guide/rlvr-and-slm",
        icon: "bot",
        accent: "#34d399",
      },
      {
        name: "AI Agents & MCP Workflows",
        tagline: "Configure Claude, Cursor & closed-loop synthesis pipelines",
        href: "/guide/ai-agents",
        icon: "sparkles",
        accent: "#a78bfa",
      },
      {
        name: "Clean-Room Standard Libraries",
        tagline: "93 zero-I/O WASM libraries with open standards provenance",
        href: "/guide/cleanroom-standard-libraries",
        icon: "box",
        accent: "#2dd4bf",
      },
      {
        name: "Air-Gapped Enterprise Appliance",
        tagline: "Zero-egress K8s/Docker, Ed25519 licensing & sovereign AI",
        href: "/guide/air-gapped-appliance",
        icon: "shield",
        accent: "#818cf8",
      },
    ],
  },
  {
    id: "languages",
    label: `Polyglot Languages (${totalLangs} Formats)`,
    items: [
      {
        name: "Overview & Matrix",
        tagline: `Interactive matrix across all ${totalLangs} simulation & CAE formats`,
        href: "/languages/overview",
        icon: "grid",
        accent: "#22d3ee",
      },
      {
        name: "Modelica (.mo)",
        tagline: "Acausal multi-domain physical systems & MSL 4.0",
        href: "/languages/modelica",
        icon: "activity",
        accent: "#818cf8",
      },
      {
        name: "SysML v2, ReqIF & OSCAL",
        tagline: "Systems architecture, KerML, requirements & NIST OSCAL",
        href: "/languages/sysml2",
        icon: "workflow",
        accent: "#38bdf8",
      },
      {
        name: "Simulink & SSP / FMI",
        tagline: "Block diagrams, state machines & FMU system packaging",
        href: "/languages/simulink",
        icon: "box",
        accent: "#34d399",
      },
      {
        name: "STEP CAD, QIF & OpenSCAD",
        tagline: "ISO 10303 AP242 B-Rep, QIF metrology & CSG solids",
        href: "/languages/step",
        icon: "cube",
        accent: "#2dd4bf",
      },
      {
        name: "Power Systems & EMT",
        tagline: "PSCAD EMT, Siemens PSS/E, OpenDSS & SPICE netlists",
        href: "/languages/pscad",
        icon: "zap",
        accent: "#facc15",
      },
    ],
  },
  {
    id: "toolchain-reference",
    label: "Toolchain & Reference",
    items: [
      {
        name: "CLI Command Reference",
        tagline: "Complete reference for all msx commands, actions & flags",
        href: "/cli/commands",
        icon: "terminal",
        accent: "#34d399",
      },
      {
        name: "Compiler Linter Rules",
        tagline: `Searchable catalog of ${totalRules} static diagnostics across ${totalLangs} formats`,
        href: "/reference/linter-rules",
        icon: "check",
        accent: "#22d3ee",
      },
      {
        name: "InfoSec & Procurement Pack",
        tagline: "Zero-egress architecture, OIDC, NERC CIP, CEII & ITAR",
        href: "/guide/security-and-procurement",
        icon: "shield",
        accent: "#fbbf24",
      },
      {
        name: "Standards & Export Formats",
        tagline: "FMI 2.0/3.0, SSP, Croissant JSON-LD, SARIF & ReqIF",
        href: "/reference/export-formats",
        icon: "upload",
        accent: "#38bdf8",
      },
      {
        name: "MCP & IDE Reference",
        tagline: `All ${METRICS.mcpTools} MCP tool schemas, LSP capabilities & DAP debugger`,
        href: "/reference/mcp-and-ide",
        icon: "layers",
        accent: "#a78bfa",
      },
      ...(isPricingEnabled
        ? [
            {
              name: "Pricing & Sovereign Pilots",
              tagline: "Community edition, academic labs & air-gapped appliances",
              href: "/pricing",
              icon: "shield" as const,
              accent: "#34d399",
            },
          ]
        : []),
    ],
  },
];

const feature: MegaMenuFeature = {
  eyebrow: `Polyglot Compiler & Dataset Engine`,
  title: "Compile, verify & build datasets",
  body: `Audit multi-format engineering repositories through 4 formal gates into certified Relational Zonotope training shards.`,
  code: "msx ml-dataset compile ./models --out-dir ./shards",
  ctaLabel: `Browse all ${totalLangs} languages`,
  ctaHref: "/languages/overview",
};

const footerLinks: MegaMenuFooterLink[] = [
  { label: "Documentation Home", href: "/guide/introduction", icon: "globe" },
  { label: `All ${totalLangs} Languages Matrix`, href: "/languages/overview", icon: "grid" },
  { label: "RLVR & Certified Datasets", href: "/guide/rlvr-and-slm", icon: "bot" },
  { label: "Air-Gapped Appliance", href: "/guide/air-gapped-appliance", icon: "shield" },
  {
    label: "PDF Reference Manual",
    href: "/modelscript-reference-manual.pdf",
    icon: "download",
    target: "_blank",
  },
  { label: "LLM Context (llms.txt)", href: "/llms.txt", icon: "sparkles", target: "_blank" },
];
</script>

<template>
  <NavMegaMenu
    menu-id="docs"
    label="Docs"
    :active-prefixes="['/guide/', '/cli/', '/reference/', '/languages/']"
    :columns="columns"
    :feature="feature"
    :footer-links="footerLinks"
    :mobile-all-link="{ label: 'Documentation Home →', href: '/guide/introduction' }"
    :screen-menu="props.screenMenu"
  />
</template>
