<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { computed } from "vue";
import { isPricingEnabled } from "../data/feature-flags";
import { METRICS } from "../data/metrics";
import { useI18n } from "../i18n";
import NavMegaMenu, { type MegaMenuColumn, type MegaMenuFeature, type MegaMenuFooterLink } from "./NavMegaMenu.vue";

const { t } = useI18n();

const props = defineProps<{ screenMenu?: boolean }>();

const totalRules = METRICS.lintRulesFormatted;
const totalLangs = METRICS.languages;

const columns = computed<MegaMenuColumn[]>(() => [
  {
    id: "getting-started",
    label: t("docsMenu.col1.label"),
    items: [
      { name: t("docsMenu.col1.intro.name"), tagline: t("docsMenu.col1.intro.tag"), href: "/guide/introduction", icon: "globe", accent: "#22d3ee" },
      { name: t("docsMenu.col1.start.name"), tagline: t("docsMenu.col1.start.tag"), href: "/guide/getting-started", icon: "play", accent: "#38bdf8" },
      { name: t("docsMenu.col1.rlvr.name"), tagline: t("docsMenu.col1.rlvr.tag"), href: "/guide/rlvr-and-slm", icon: "bot", accent: "#34d399" },
      { name: t("docsMenu.col1.agents.name"), tagline: t("docsMenu.col1.agents.tag"), href: "/guide/ai-agents", icon: "sparkles", accent: "#a78bfa" },
      { name: t("docsMenu.col1.stdlibs.name"), tagline: t("docsMenu.col1.stdlibs.tag", { count: METRICS.cleanroomStdlibs }), href: "/guide/cleanroom-standard-libraries", icon: "box", accent: "#2dd4bf" },
      { name: t("docsMenu.col1.airgap.name"), tagline: t("docsMenu.col1.airgap.tag"), href: "/guide/air-gapped-appliance", icon: "shield", accent: "#818cf8" },
    ],
  },
  {
    id: "languages",
    label: t("docsMenu.col2.label", { count: totalLangs }),
    items: [
      { name: t("docsMenu.col2.overview.name"), tagline: t("docsMenu.col2.overview.tag", { total: totalLangs, eng: METRICS.engineeringLanguages }), href: "/languages/overview", icon: "grid", accent: "#22d3ee" },
      { name: t("docsMenu.col2.modelica.name"), tagline: t("docsMenu.col2.modelica.tag"), href: "/languages/modelica", icon: "activity", accent: "#818cf8" },
      { name: t("docsMenu.col2.sysml.name"), tagline: t("docsMenu.col2.sysml.tag"), href: "/languages/sysml2", icon: "workflow", accent: "#38bdf8" },
      { name: t("docsMenu.col2.simulink.name"), tagline: t("docsMenu.col2.simulink.tag"), href: "/languages/simulink", icon: "box", accent: "#34d399" },
      { name: t("docsMenu.col2.cad.name"), tagline: t("docsMenu.col2.cad.tag"), href: "/languages/step", icon: "cube", accent: "#2dd4bf" },
      { name: t("docsMenu.col2.power.name"), tagline: t("docsMenu.col2.power.tag"), href: "/languages/pscad", icon: "zap", accent: "#facc15" },
    ],
  },
  {
    id: "toolchain-reference",
    label: t("docsMenu.col3.label"),
    items: [
      { name: t("docsMenu.col3.cli.name"), tagline: t("docsMenu.col3.cli.tag"), href: "/cli/commands", icon: "terminal", accent: "#34d399" },
      { name: t("docsMenu.col3.lints.name"), tagline: t("docsMenu.col3.lints.tag", { rules: totalRules, langs: totalLangs }), href: "/reference/linter-rules", icon: "check", accent: "#22d3ee" },
      { name: t("docsMenu.col3.infosec.name"), tagline: t("docsMenu.col3.infosec.tag"), href: "/guide/security-and-procurement", icon: "shield", accent: "#fbbf24" },
      { name: t("docsMenu.col3.exports.name"), tagline: t("docsMenu.col3.exports.tag"), href: "/reference/export-formats", icon: "upload", accent: "#38bdf8" },
      { name: t("docsMenu.col3.mcp.name"), tagline: t("docsMenu.col3.mcp.tag", { tools: METRICS.mcpTools }), href: "/reference/mcp-and-ide", icon: "layers", accent: "#a78bfa" },
      ...(isPricingEnabled
        ? [{ name: t("docsMenu.col3.pricing.name"), tagline: t("docsMenu.col3.pricing.tag"), href: "/pricing", icon: "shield" as const, accent: "#34d399" }]
        : []),
    ],
  },
]);

const feature = computed<MegaMenuFeature>(() => ({
  eyebrow: t("docsMenu.feat.eyebrow"),
  title: t("docsMenu.feat.title"),
  body: t("docsMenu.feat.body"),
  code: "msx ml-dataset compile ./models --out-dir ./shards",
  ctaLabel: t("docsMenu.feat.cta", { count: totalLangs }),
  ctaHref: "/languages/overview",
}));

const footerLinks = computed<MegaMenuFooterLink[]>(() => [
  { label: t("docsMenu.foot.home"), href: "/guide/introduction", icon: "globe" },
  { label: t("docsMenu.foot.matrix", { count: totalLangs }), href: "/languages/overview", icon: "grid" },
  { label: t("docsMenu.foot.rlvr"), href: "/guide/rlvr-and-slm", icon: "bot" },
  { label: t("docsMenu.foot.airgap"), href: "/guide/air-gapped-appliance", icon: "shield" },
  { label: t("docsMenu.foot.pdf"), href: "/modelscript-reference-manual.pdf", icon: "download", target: "_blank" },
]);
</script>

<template>
  <NavMegaMenu
    menu-id="docs"
    :label="t('nav.docs')"
    :active-prefixes="['/guide/', '/cli/', '/reference/', '/languages/']"
    :columns="columns"
    :feature="feature"
    :footer-links="footerLinks"
    :mobile-all-link="{ label: t('docsMenu.mobileAll'), href: '/guide/introduction' }"
    :screen-menu="props.screenMenu"
  />
</template>
