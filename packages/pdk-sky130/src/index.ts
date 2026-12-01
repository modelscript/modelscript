// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  HttpRangePdkProvider,
  MemoryPdkProvider,
  SKY130A_MANIFEST,
  decodeMspdkContainer,
  type HttpRangePdkOptions,
  type PdkChunkCache,
  type PdkManifest,
  type PdkMirrorEndpoint,
} from "@modelscript/eda/pdk";
import { BUNDLED_SKY130A_HD_MSPDK_BASE64 } from "./bundled-sky130-data.js";
import { BUNDLED_SKY130A_SRAM_MSPDK_BASE64 } from "./bundled-sky130-sram-data.js";

export const SKY130_PDK_MANIFEST: PdkManifest = SKY130A_MANIFEST;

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
 * Apache-2.0 SkyWater SKY130A (`sky130_fd_sc_hd`, 126 foundry cells including
 * physical `fill_*`, `decap_*`, `diode_2`, `tap*`, `conb_1`, `clkbuf_*` and `x1/x2/x4` multi-drive variants).
 */
export function createBundledSky130PdkProvider(): MemoryPdkProvider {
  return decodeMspdkContainer(decodeBase64ToBytes(BUNDLED_SKY130A_HD_MSPDK_BASE64)).toMemoryProvider();
}

/**
 * Creates an offline, zero-network `MemoryPdkProvider` backed by the bundled
 * Apache-2.0 SkyWater SKY130A OpenRAM SRAM hard macros (`sky130_sram_1kbyte_1rw1r_32x256_8`,
 * `sky130_sram_1kbyte_1rw1r_8x1024_8`, `sky130_sram_2kbyte_1rw1r_32x512_8`) with full pin
 * geometries, Liberty timing, and `OBS` routing blockage halos.
 */
export function createBundledSky130SramProvider(): MemoryPdkProvider {
  return decodeMspdkContainer(decodeBase64ToBytes(BUNDLED_SKY130A_SRAM_MSPDK_BASE64)).toMemoryProvider();
}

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
