// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  HttpRangePdkProvider,
  IHP_SG13G2_MANIFEST,
  MemoryPdkProvider,
  decodeMspdkContainer,
  type HttpRangePdkOptions,
  type PdkChunkCache,
  type PdkManifest,
  type PdkMirrorEndpoint,
} from "@modelscript/eda/pdk";
import { BUNDLED_IHP_SG13G2_STDCELL_MSPDK_BASE64 } from "./bundled-ihp-sg13g2-data.js";

export const IHP_SG13G2_PDK_MANIFEST: PdkManifest = IHP_SG13G2_MANIFEST;

function decodeBase64ToBytes(b64: string): Uint8Array {
  if (typeof globalThis.atob === "function") {
    const bin = globalThis.atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return new Uint8Array(Buffer.from(b64, "base64"));
}

/**
 * Creates an offline, zero-network `MemoryPdkProvider` backed by the bundled
 * Apache-2.0 IHP SG13G2 BiCMOS 130nm (`sg13g2_stdcell`, 0.48 um pitch / 3.78 um row height,
 * 65 cells including `x1/x2/x4` multi-drive variants and physical `fill`/`decap`/`antennanp`/`tap`/`clkbuf`).
 */
export function createBundledIhpSg13g2PdkProvider(): MemoryPdkProvider {
  return decodeMspdkContainer(decodeBase64ToBytes(BUNDLED_IHP_SG13G2_STDCELL_MSPDK_BASE64)).toMemoryProvider();
}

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
