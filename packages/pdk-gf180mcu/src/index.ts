// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  GF180MCU_MANIFEST,
  HttpRangePdkProvider,
  MemoryPdkProvider,
  decodeMspdkContainer,
  type HttpRangePdkOptions,
  type PdkChunkCache,
  type PdkManifest,
  type PdkMirrorEndpoint,
} from "@modelscript/eda/pdk";
import { BUNDLED_GF180MCU_7T5V0_MSPDK_BASE64 } from "./bundled-gf180mcu-data.js";

export const GF180MCU_PDK_MANIFEST: PdkManifest = GF180MCU_MANIFEST;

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
 * Apache-2.0 GlobalFoundries GF180MCU D (`gf180mcu_fd_sc_mcu7t5v0`, 0.56 um pitch / 3.92 um row height,
 * 65 cells including `x1/x2/x4` multi-drive variants and physical `fill`/`fillcap`/`antenna`/`filltie`/`clkbuf`).
 */
export function createBundledGf180McuPdkProvider(): MemoryPdkProvider {
  return decodeMspdkContainer(decodeBase64ToBytes(BUNDLED_GF180MCU_7T5V0_MSPDK_BASE64)).toMemoryProvider();
}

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
