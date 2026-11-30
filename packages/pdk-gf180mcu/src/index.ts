// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  GF180MCU_MANIFEST,
  HttpRangePdkProvider,
  type HttpRangePdkOptions,
  type PdkChunkCache,
  type PdkManifest,
  type PdkMirrorEndpoint,
} from "@modelscript/eda/pdk";

export const GF180MCU_PDK_MANIFEST: PdkManifest = GF180MCU_MANIFEST;

export interface Gf180McuProviderOptions {
  /** Override mirror base URL (also honors `MSX_PDK_MIRROR_URL` when running in Node). */
  mirrorUrl?: string | undefined;
  cache?: PdkChunkCache | undefined;
  fetchImpl?: HttpRangePdkOptions["fetchImpl"] | undefined;
}

/**
 * Creates a lazy HTTP Range streaming `PdkProvider` for GlobalFoundries GF180MCU D
 * backed by S3-compatible CDN + GitHub Releases mirrors.
 */
export function createGf180McuPdkProvider(options?: Gf180McuProviderOptions): HttpRangePdkProvider {
  const envUrl = typeof process !== "undefined" ? process.env?.["MSX_PDK_MIRROR_URL"]?.trim() : undefined;
  const override = options?.mirrorUrl?.trim() || envUrl;
  const mirrors: PdkMirrorEndpoint[] = override
    ? [{ kind: "http", baseUrl: override, priority: 0 }, ...GF180MCU_PDK_MANIFEST.mirrors]
    : [...GF180MCU_PDK_MANIFEST.mirrors];

  return new HttpRangePdkProvider({
    manifest: GF180MCU_PDK_MANIFEST,
    mirrors,
    cache: options?.cache,
    fetchImpl: options?.fetchImpl,
  });
}
