<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { computed } from "vue";
import { METRICS } from "../data/metrics";
import { useNetworkOrigin, useThemeMode, useWorkbenchUrls, withThemeParam } from "../util/network";
import NavMegaMenu, { type MegaMenuColumn, type MegaMenuFeature, type MegaMenuFooterLink } from "./NavMegaMenu.vue";

const props = defineProps<{ screenMenu?: boolean }>();

const themeMode = useThemeMode();
const { networkOrigin } = useNetworkOrigin();
const { editorUrl, studioUrl } = useWorkbenchUrls();
const networkHref = computed(() => withThemeParam(`${networkOrigin.value}/explore`, themeMode.value));
const networkLabel = computed(() => {
  try {
    const host = new URL(networkOrigin.value).host;
    return `ModelScript Network (${host})`;
  } catch {
    return "ModelScript Network (modelscript.net)";
  }
});

const columns = computed<MegaMenuColumn[]>(() => [
  {
    id: "surfaces",
    label: "Workbenches & Surfaces",
    items: [
      {
        name: "ModelScript Editor",
        tagline: "Zero-install drafting, schematics & live simulator",
        href: editorUrl.value,
        icon: "play",
        accent: "#22d3ee",
        target: "_blank",
      },
      {
        name: "ModelScript Studio",
        tagline: "VS Code workbench with schematics, 3D CAD & plots",
        href: studioUrl.value,
        icon: "layers",
        accent: "#818cf8",
        target: "_blank",
      },
      {
        name: "VS Code Extension",
        tagline: "Polyglot LSP, diagnostics & simulation debugger",
        href: "https://marketplace.visualstudio.com/items?itemName=modelscript.modelscript",
        icon: "code",
        accent: "#38bdf8",
        target: "_blank",
      },
      {
        name: "Self-Hosted & Air-Gapped",
        tagline: "Docker & Kubernetes builds for offline environments",
        href: "/network/self-hosting",
        icon: "download",
        accent: "#34d399",
      },
    ],
  },
  {
    id: "engine",
    label: "Engine & Math Core",
    items: [
      {
        name: "Compiler Architecture",
        tagline: "WASM GLR parser, Salsa query DAG & linear DAE arena",
        href: "/architecture/overview",
        icon: "cpu",
        accent: "#818cf8",
      },
      {
        name: "Algorithms & Solvers",
        tagline: "Pantelides index reduction, BLT, tearing & IDA/CVODE",
        href: "/algorithms/overview",
        icon: "activity",
        accent: "#2dd4bf",
      },
      {
        name: "Triple Graph Grammars",
        tagline: "Bidirectional sync across SysML v2, Modelica & CAD",
        href: "/architecture/tgg",
        icon: "link",
        accent: "#38bdf8",
      },
      {
        name: "Formal Verification & SMT",
        tagline: "22 Nelson-Oppen theories, CHC/IC3 & abstract domains",
        href: "/architecture/theory-coordinator",
        icon: "shield",
        accent: "#34d399",
      },
    ],
  },
  {
    id: "cloud-hil",
    label: "HIL, Cloud & Network",
    items: [
      {
        name: `MCP Tool Server (${METRICS.mcpTools} Tools)`,
        tagline: "Closed-loop tool calling for Claude, Cursor & agents",
        href: "/reference/mcp-and-ide",
        icon: "sparkles",
        accent: "#a78bfa",
      },
      {
        name: "SIL & Real-Time HIL",
        tagline: "Deterministic fixed-step WebAssembly execution",
        href: "/architecture/hil-wasm-runtime",
        icon: "gauge",
        accent: "#fb7185",
      },
      {
        name: "ModelScript Network & Hub",
        tagline: "Federated engineering network, registry & CAS",
        href: "/network/overview",
        icon: "globe",
        accent: "#38bdf8",
      },
      {
        name: "Cloud HPC Simulation",
        tagline: "Slurm cluster offload & batched parameter sweeps",
        href: "/network/cloud-hpc",
        icon: "zap",
        accent: "#fbbf24",
      },
      {
        name: "ActivityPub Federation",
        tagline: "Decentralized model graphs, peer remotes & follow",
        href: "/network/federation",
        icon: "link",
        accent: "#34d399",
      },
    ],
  },
]);

const feature: MegaMenuFeature = {
  eyebrow: "Agentic Engineering",
  title: "Ground AI agents in physics & proofs",
  body: `Expose ${METRICS.mcpTools} compiler, solver, and SMT verification tools to AI assistants over the Model Context Protocol.`,
  code: "npx -y @modelscript/mcp",
  ctaLabel: "Explore MCP & IDE Workbench",
  ctaHref: "/reference/mcp-and-ide",
};

const footerLinks = computed<MegaMenuFooterLink[]>(() => [
  { label: "Enterprise & Regulated Teams", href: "/enterprise", icon: "shield" },
  { label: networkLabel.value, href: networkHref.value, icon: "globe", target: "_blank" },
  { label: "Self-Hosting Guide", href: "/network/self-hosting", icon: "database" },
  { label: "Package Registry", href: "/network/package-registry", icon: "box" },
  { label: "Compiler Architecture", href: "/architecture/overview", icon: "cpu" },
  { label: "Algorithms Catalog (15 engines)", href: "/algorithms/overview", icon: "activity" },
]);
</script>

<template>
  <NavMegaMenu
    menu-id="platform"
    label="Platform"
    :active-prefixes="['/architecture/', '/algorithms/', '/network/', '/enterprise']"
    :columns="columns"
    :feature="feature"
    :footer-links="footerLinks"
    :mobile-all-link="{ label: 'Compiler Architecture →', href: '/architecture/overview' }"
    :screen-menu="props.screenMenu"
  />
</template>

