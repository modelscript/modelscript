// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  HttpRangePdkProvider,
  IHP_SG13G2_MANIFEST,
  type HttpRangePdkOptions,
  type PdkChunkCache,
  type PdkManifest,
  type PdkMirrorEndpoint,
} from "@modelscript/eda/pdk";

export const IHP_SG13G2_PDK_MANIFEST: PdkManifest = IHP_SG13G2_MANIFEST;

export interface IhpSg13g2ProviderOptions {
  /** Override mirror base URL (also honors `MSX_PDK_MIRROR_URL` when running in Node). */
  mirrorUrl?: string | undefined;
  cache?: PdkChunkCache | undefined;
  fetchImpl?: HttpRangePdkOptions["fetchImpl"] | undefined;
}

/**
 * Creates a lazy HTTP Range streaming `PdkProvider` for IHP SG13G2 BiCMOS 130nm
 * backed by S3-compatible CDN + GitHub Releases mirrors.
 */
export function createIhpSg13g2PdkProvider(options?: IhpSg13g2ProviderOptions): HttpRangePdkProvider {
  const envUrl = typeof process !== "undefined" ? process.env?.["MSX_PDK_MIRROR_URL"]?.trim() : undefined;
  const override = options?.mirrorUrl?.trim() || envUrl;
  const mirrors: PdkMirrorEndpoint[] = override
    ? [{ kind: "http", baseUrl: override, priority: 0 }, ...IHP_SG13G2_PDK_MANIFEST.mirrors]
    : [...IHP_SG13G2_PDK_MANIFEST.mirrors];

  return new HttpRangePdkProvider({
    manifest: IHP_SG13G2_PDK_MANIFEST,
    mirrors,
    cache: options?.cache,
    fetchImpl: options?.fetchImpl,
  });
}
