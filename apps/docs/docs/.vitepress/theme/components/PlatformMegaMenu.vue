<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { computed } from "vue";
import { isEnterpriseEnabled } from "../data/feature-flags";
import { METRICS } from "../data/metrics";
import { useNetworkOrigin, useThemeMode, useWorkbenchUrls, withThemeParam } from "../util/network";
import NavMegaMenu, { type MegaMenuColumn, type MegaMenuFeature, type MegaMenuFooterLink } from "./NavMegaMenu.vue";

const props = defineProps<{ screenMenu?: boolean }>();

const themeMode = useThemeMode();
const { networkOrigin } = useNetworkOrigin();
const { editorUrl, studioUrl } = useWorkbenchUrls();
const networkHref = computed(() => withThemeParam(`${networkOrigin.value}/packages`, themeMode.value));
const networkLabel = computed(() => {
  try {
    const host = new URL(networkOrigin.value).host;
    return `ModelScript Commons (${host})`;
  } catch {
    return "ModelScript Commons (modelscript.net)";
  }
});

const columns = computed<MegaMenuColumn[]>(() => [
  {
    id: "surfaces",
    label: "Workbenches & Appliances",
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
        href: "/guide/installation",
        icon: "code",
        accent: "#38bdf8",
      },
      {
        name: "Air-Gapped Appliance",
        tagline: "Zero-egress Docker & K8s for ITAR, CEII & NERC CIP",
        href: "/guide/air-gapped-appliance",
        icon: "shield",
        accent: "#34d399",
      },
    ],
  },
  {
    id: "engine",
    label: "Compiler, Stdlibs & Proofs",
    items: [
      {
        name: "Compiler Architecture",
        tagline: "WASM GLR parser, Salsa query DAG & linear DAE arena",
        href: "/architecture/overview",
        icon: "cpu",
        accent: "#818cf8",
      },
      {
        name: `Clean-Room Libraries (${METRICS.cleanroomStdlibs})`,
        tagline: "Zero-dongle WASM physics for PSS/E, Simulink & Aspen",
        href: "/guide/cleanroom-standard-libraries",
        icon: "box",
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
        name: `${METRICS.theoryOracles}-Oracle Formal Verifier`,
        tagline: "Nelson-Oppen theories, Zonotopes & abstract domains",
        href: "/architecture/theory-coordinator",
        icon: "shield",
        accent: "#34d399",
      },
    ],
  },
  {
    id: "physical-ai-hpc",
    label: "Physical AI, HPC & Commons",
    items: [
      {
        name: "RLVR, Datasets & SLMs",
        tagline: "Anti-hack RLVR gyms, 4-gate datasets & WebGPU SLMs",
        href: "/guide/rlvr-and-slm",
        icon: "bot",
        accent: "#22d3ee",
      },
      {
        name: `MCP Tool Server (${METRICS.mcpTools} Tools)`,
        tagline: "Closed-loop tool calling for Claude, Cursor & agents",
        href: "/reference/mcp-and-ide",
        icon: "sparkles",
        accent: "#a78bfa",
      },
      {
        name: "100k-Case HPC Sweeps",
        tagline: "Slurm & Kubernetes sharded sweeps and RL rollouts",
        href: "/guide/hpc-batch-sweeps",
        icon: "zap",
        accent: "#fbbf24",
      },
      {
        name: "SIL & Real-Time HIL",
        tagline: "Deterministic fixed-step WebAssembly execution",
        href: "/architecture/hil-wasm-runtime",
        icon: "gauge",
        accent: "#fb7185",
      },
      {
        name: "Commons & Registry (Preview)",
        tagline: "Browsable class encyclopedia, datasets & citations",
        href: "/network/overview",
        icon: "globe",
        accent: "#38bdf8",
      },
    ],
  },
]);

const feature: MegaMenuFeature = {
  eyebrow: "Physical AI & RLVR",
  title: "Turn physics into verifiable rewards",
  body: `Run ${METRICS.theoryOracles}-oracle formal RLVR rollouts, compile 4-gate certified datasets, and expose ${METRICS.mcpTools} MCP tools across ${METRICS.engineeringLanguages} engineering formats.`,
  code: "msx rlvr-serve --port 8765 --workers 8",
  ctaLabel: "Explore RLVR, Datasets & SLMs",
  ctaHref: "/guide/rlvr-and-slm",
};

const footerLinks = computed<MegaMenuFooterLink[]>(() => [
  ...(isEnterpriseEnabled
    ? [{ label: "Enterprise & Sovereign Labs", href: "/enterprise", icon: "shield" as const }]
    : []),
  { label: "Air-Gapped Appliance", href: "/guide/air-gapped-appliance", icon: "database" },
  { label: `${METRICS.cleanroomStdlibs} Clean-Room Libraries`, href: "/guide/cleanroom-standard-libraries", icon: "box" },
  { label: networkLabel.value, href: networkHref.value, icon: "globe", target: "_blank" },
  { label: "Algorithms Catalog", href: "/algorithms/overview", icon: "activity" },
]);

const activePrefixes = computed<string[]>(() => [
  "/architecture/",
  "/algorithms/",
  "/network/",
  ...(isEnterpriseEnabled ? ["/enterprise"] : []),
]);
</script>

<template>
  <NavMegaMenu
    menu-id="platform"
    label="Platform"
    :active-prefixes="activePrefixes"
    :columns="columns"
    :feature="feature"
    :footer-links="footerLinks"
    :mobile-all-link="{ label: 'Compiler Architecture →', href: '/architecture/overview' }"
    :screen-menu="props.screenMenu"
  />
</template>
