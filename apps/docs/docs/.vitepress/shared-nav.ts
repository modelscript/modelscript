// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DefaultTheme } from "vitepress";

export const DOCS_PROD_ORIGIN = "https://modelscript.org";

export const SHARED_SOCIAL_LINKS: DefaultTheme.SocialLink[] = [
  { icon: "github", link: "https://github.com/modelscript/modelscript", ariaLabel: "GitHub repository" },
  { icon: "x", link: "https://x.com/modelscript", ariaLabel: "ModelScript on X" },
  { icon: "linkedin", link: "https://www.linkedin.com/company/modelscript", ariaLabel: "ModelScript on LinkedIn" },
];

export interface SiteNavOptions {
  /** Whether the Pricing link should be included. Defaults to true. */
  isPricingEnabled?: boolean;
}

/**
 * Top navigation bar for the unified `modelscript.org` portal (docs + blog).
 */
export function createSiteNav(options: SiteNavOptions = {}): DefaultTheme.NavItem[] {
  const isPricingEnabled = options.isPricingEnabled ?? true;

  return [
    { component: "PlatformMegaMenu" },
    { component: "IndustriesMegaMenu" },
    { component: "DocsMegaMenu" },
    { text: "Blog", link: "/blog/", activeMatch: "^/blog/" },
    ...(isPricingEnabled ? [{ text: "Pricing", link: "/pricing" }] : []),
    { text: "Contact", link: "/contact" },
    { component: "ModelScriptEditorNavPill" },
  ];
}
