// SPDX-License-Identifier: AGPL-3.0-or-later

import type { HeroExample } from "./constants";

export type { HeroExample };

export interface ModelScriptAnchor {
  elementId?: string;
  [key: string]: unknown;
}

export interface ModelScriptDecodedPayload {
  v?: number;
  lang?: string;
  code?: string;
  title?: string;
  view?: string;
  anchor?: ModelScriptAnchor;
  [key: string]: unknown;
}
