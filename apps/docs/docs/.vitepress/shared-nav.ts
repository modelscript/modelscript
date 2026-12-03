// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DefaultTheme } from "vitepress";

export const DOCS_PROD_ORIGIN = "https://modelscript.org";

export const SHARED_SOCIAL_LINKS: DefaultTheme.SocialLink[] = [
  { icon: "github", link: "https://github.com/modelscript/modelscript", ariaLabel: "GitHub repository" },
  {
    icon: {
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor"><path d="M1.763 0C.786 0 0 .786 0 1.763v20.474C0 23.214.786 24 1.763 24h20.474c.977 0 1.763-.786 1.763-1.763V1.763C24 .786 23.214 0 22.237 0zM5.13 5.323l13.837.019-.009 13.836h-3.464l.01-10.382h-3.456L12.04 19.17H5.113z"/></svg>',
    },
    link: "https://www.npmjs.com/package/@modelscript/cli",
    ariaLabel: "npm package",
  },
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
