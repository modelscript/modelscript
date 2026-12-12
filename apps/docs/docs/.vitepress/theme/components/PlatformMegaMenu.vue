<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { computed } from "vue";
import { isEnterpriseEnabled } from "../data/feature-flags";
import { METRICS } from "../data/metrics";
import { useI18n } from "../i18n";
import { useNetworkOrigin, useThemeMode, useWorkbenchUrls, withThemeParam } from "../util/network";
import NavMegaMenu, { type MegaMenuColumn, type MegaMenuFeature, type MegaMenuFooterLink } from "./NavMegaMenu.vue";

const { t } = useI18n();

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
    label: t("platformMenu.col1.label"),
    items: [
      { name: t("platformMenu.col1.editor.name"), tagline: t("platformMenu.col1.editor.tag"), href: editorUrl.value, icon: "play", accent: "#22d3ee", target: "_blank" },
      { name: t("platformMenu.col1.studio.name"), tagline: t("platformMenu.col1.studio.tag"), href: studioUrl.value, icon: "layers", accent: "#818cf8", target: "_blank" },
      { name: t("platformMenu.col1.vscode.name"), tagline: t("platformMenu.col1.vscode.tag"), href: "/guide/installation", icon: "code", accent: "#38bdf8" },
      { name: t("platformMenu.col1.airgap.name"), tagline: t("platformMenu.col1.airgap.tag"), href: "/guide/air-gapped-appliance", icon: "shield", accent: "#34d399" },
    ],
  },
  {
    id: "engine",
    label: t("platformMenu.col2.label"),
    items: [
      { name: t("platformMenu.col2.arch.name"), tagline: t("platformMenu.col2.arch.tag"), href: "/architecture/overview", icon: "cpu", accent: "#818cf8" },
      { name: t("platformMenu.col2.stdlibs.name", { count: METRICS.cleanroomStdlibs }), tagline: t("platformMenu.col2.stdlibs.tag"), href: "/guide/cleanroom-standard-libraries", icon: "box", accent: "#2dd4bf" },
      { name: t("platformMenu.col2.tgg.name"), tagline: t("platformMenu.col2.tgg.tag"), href: "/architecture/tgg", icon: "link", accent: "#38bdf8" },
      { name: t("platformMenu.col2.oracles.name", { count: METRICS.theoryOracles }), tagline: t("platformMenu.col2.oracles.tag"), href: "/architecture/theory-coordinator", icon: "shield", accent: "#34d399" },
    ],
  },
  {
    id: "physical-ai-hpc",
    label: t("platformMenu.col3.label"),
    items: [
      { name: t("platformMenu.col3.rlvr.name"), tagline: t("platformMenu.col3.rlvr.tag"), href: "/guide/rlvr-and-slm", icon: "bot", accent: "#22d3ee" },
      { name: t("platformMenu.col3.mcp.name", { count: METRICS.mcpTools }), tagline: t("platformMenu.col3.mcp.tag"), href: "/reference/mcp-and-ide", icon: "sparkles", accent: "#a78bfa" },
      { name: t("platformMenu.col3.hpc.name"), tagline: t("platformMenu.col3.hpc.tag"), href: "/guide/hpc-batch-sweeps", icon: "zap", accent: "#fbbf24" },
      { name: t("platformMenu.col3.hil.name"), tagline: t("platformMenu.col3.hil.tag"), href: "/architecture/hil-wasm-runtime", icon: "gauge", accent: "#fb7185" },
      { name: t("platformMenu.col3.commons.name"), tagline: t("platformMenu.col3.commons.tag"), href: "/network/overview", icon: "globe", accent: "#38bdf8" },
    ],
  },
]);

const feature = computed<MegaMenuFeature>(() => ({
  eyebrow: t("platformMenu.feat.eyebrow"),
  title: t("platformMenu.feat.title"),
  body: t("platformMenu.feat.body", { oracles: METRICS.theoryOracles, tools: METRICS.mcpTools, langs: METRICS.engineeringLanguages }),
  code: "msx rlvr-serve --port 8765 --workers 8",
  ctaLabel: t("platformMenu.feat.cta"),
  ctaHref: "/guide/rlvr-and-slm",
}));

const footerLinks = computed<MegaMenuFooterLink[]>(() => [
  ...(isEnterpriseEnabled
    ? [{ label: t("platformMenu.foot.enterprise"), href: "/enterprise", icon: "shield" as const }]
    : []),
  { label: t("platformMenu.foot.airgap"), href: "/guide/air-gapped-appliance", icon: "database" },
  { label: t("platformMenu.foot.stdlibs", { count: METRICS.cleanroomStdlibs }), href: "/guide/cleanroom-standard-libraries", icon: "box" },
  { label: networkLabel.value, href: networkHref.value, icon: "globe", target: "_blank" },
  { label: t("platformMenu.foot.algos"), href: "/algorithms/overview", icon: "activity" },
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
    :label="t('nav.platform')"
    :active-prefixes="activePrefixes"
    :columns="columns"
    :feature="feature"
    :footer-links="footerLinks"
    :mobile-all-link="{ label: t('platformMenu.mobileAll'), href: '/architecture/overview' }"
    :screen-menu="props.screenMenu"
  />
</template>
