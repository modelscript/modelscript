<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { computed } from "vue";
import { INDUSTRIES, INDUSTRY_GROUPS } from "../data/industries";
import { METRICS } from "../data/metrics";
import { useI18n } from "../i18n";
import { useWorkbenchUrls } from "../util/network";
import NavMegaMenu, { type MegaMenuColumn, type MegaMenuFeature, type MegaMenuFooterLink } from "./NavMegaMenu.vue";

const { t } = useI18n();

const props = defineProps<{ screenMenu?: boolean }>();

const { editorUrl } = useWorkbenchUrls();

const columns = computed<MegaMenuColumn[]>(() =>
  INDUSTRY_GROUPS.map((g) => ({
    id: g.id,
    label: t(`industriesMenu.group.${g.id}` as `industriesMenu.group.energy`),
    items: INDUSTRIES.filter((i) => i.group === g.id).map((item) => ({
      name: item.name,
      tagline: item.tagline,
      href: `/industries/${item.slug}`,
      icon: item.icon,
      accent: item.accent,
    })),
  })),
);

const feature = computed<MegaMenuFeature>(() => ({
  eyebrow: t("industriesMenu.feat.eyebrow"),
  title: t("industriesMenu.feat.title"),
  body: t("industriesMenu.feat.body"),
  code: "msx pscad verify-ieee2800 Plant.pscx",
  ctaLabel: t("industriesMenu.feat.cta"),
  ctaHref: "/industries/power-systems",
}));

const footerLinks = computed<MegaMenuFooterLink[]>(() => [
  { label: t("industriesMenu.foot.all"), href: "/industries/", icon: "globe" },
  {
    label: t("industriesMenu.foot.browse", { count: METRICS.languages }),
    href: "/languages/overview",
    icon: "layers",
  },
  {
    label: t("industriesMenu.foot.tryEditor"),
    href: editorUrl.value,
    icon: "terminal",
    target: "_blank",
  },
]);
</script>

<template>
  <NavMegaMenu
    menu-id="industries"
    :label="t('nav.industries')"
    :active-prefixes="['/industries']"
    :columns="columns"
    :feature="feature"
    :footer-links="footerLinks"
    :mobile-all-link="{ label: 'All industries →', href: '/industries/' }"
    :screen-menu="props.screenMenu"
  />
</template>
