// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  HttpRangePdkProvider,
  SKY130A_MANIFEST,
  type HttpRangePdkOptions,
  type PdkChunkCache,
  type PdkManifest,
  type PdkMirrorEndpoint,
} from "@modelscript/eda/pdk";

export const SKY130_PDK_MANIFEST: PdkManifest = SKY130A_MANIFEST;

export interface Sky130ProviderOptions {
  /** Override mirror base URL (also honors `MSX_PDK_MIRROR_URL` when running in Node). */
  mirrorUrl?: string | undefined;
  cache?: PdkChunkCache | undefined;
  fetchImpl?: HttpRangePdkOptions["fetchImpl"] | undefined;
}

/**
 * Creates a lazy HTTP Range streaming `PdkProvider` for SkyWater SKY130A backed by
 * S3-compatible CDN + GitHub Releases mirrors.
 */
export function createSky130PdkProvider(options?: Sky130ProviderOptions): HttpRangePdkProvider {
  const envUrl = typeof process !== "undefined" ? process.env?.["MSX_PDK_MIRROR_URL"]?.trim() : undefined;
  const override = options?.mirrorUrl?.trim() || envUrl;
  const mirrors: PdkMirrorEndpoint[] = override
    ? [{ kind: "http", baseUrl: override, priority: 0 }, ...SKY130_PDK_MANIFEST.mirrors]
    : [...SKY130_PDK_MANIFEST.mirrors];

  return new HttpRangePdkProvider({
    manifest: SKY130_PDK_MANIFEST,
    mirrors,
    cache: options?.cache,
    fetchImpl: options?.fetchImpl,
  });
}
