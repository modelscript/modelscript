// SPDX-License-Identifier: AGPL-3.0-or-later

import { sha256HexSync } from "./binary-codecs.js";
import type { PdkManifest } from "./manifest.js";
import { MemoryPdkProvider } from "./provider.js";

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

export interface MspdkBlobEntry {
  offset: number;
  length: number;
  sha256: string;
}

export interface MspdkContainerHeader {
  magic: "MSPK";
  version: 1;
  manifest: PdkManifest;
  blobs: Record<string, MspdkBlobEntry>;
}

export interface DecodedMspdkContainer {
  manifest: PdkManifest;
  blobs: Record<string, MspdkBlobEntry>;
  getBlob(name: string): Uint8Array | undefined;
  toMemoryProvider(): MemoryPdkProvider;
}

/**
 * Encodes a `PdkManifest` and its compiled `.mslef` / `.mslib` / `.msgds` blobs into
 * a single self-contained `.mspdk` binary container (`MSPK` header + JSON index + contiguous payloads)
 * suitable for air-gapped local loading or static HTTP serving.
 */
export function encodeMspdkContainer(manifest: PdkManifest, blobs: Record<string, Uint8Array>): Uint8Array {
  const names = Object.keys(blobs).sort();
  const payloadChunks: Uint8Array[] = [];
  let rawCursor = 0;
  const prelimEntries: Array<{ name: string; relOffset: number; length: number; sha256: string }> = [];

  for (const name of names) {
    const data = blobs[name]!;
    prelimEntries.push({
      name,
      relOffset: rawCursor,
      length: data.byteLength,
      sha256: sha256HexSync(data),
    });
    payloadChunks.push(data);
    rawCursor += data.byteLength;
  }

  // Two-pass header serialization so every offset is exact relative to byte 0 of the container
  const buildHeaderJson = (baseOffset: number): Uint8Array => {
    const blobIndex: Record<string, MspdkBlobEntry> = {};
    for (const e of prelimEntries) {
      blobIndex[e.name] = { offset: baseOffset + e.relOffset, length: e.length, sha256: e.sha256 };
    }
    const headerObj: MspdkContainerHeader = {
      magic: "MSPK",
      version: 1,
      manifest,
      blobs: blobIndex,
    };
    return TEXT_ENCODER.encode(JSON.stringify(headerObj));
  };

  // Fixed prefix: 4 ("MSPK") + 2 (version u16) + 4 (headerLen u32) = 10 bytes
  const prefixSize = 10;
  let headerBytes = buildHeaderJson(prefixSize);
  for (let pass = 0; pass < 3; pass++) {
    const nextHeader = buildHeaderJson(prefixSize + headerBytes.byteLength);
    if (nextHeader.byteLength === headerBytes.byteLength) {
      headerBytes = nextHeader;
      break;
    }
    headerBytes = nextHeader;
  }

  const totalSize = prefixSize + headerBytes.byteLength + rawCursor;
  const out = new Uint8Array(totalSize);
  out.set(TEXT_ENCODER.encode("MSPK"), 0);
  const dv = new DataView(out.buffer);
  dv.setUint16(4, 1, true);
  dv.setUint32(6, headerBytes.byteLength, true);
  out.set(headerBytes, prefixSize);

  let pos = prefixSize + headerBytes.byteLength;
  for (const chunk of payloadChunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return out;
}

/** Decodes a single-file `.mspdk` archive into its manifest, zero-copy blob accessor, and `MemoryPdkProvider`. */
export function decodeMspdkContainer(bytes: Uint8Array): DecodedMspdkContainer {
  if (bytes.byteLength < 10) {
    throw new Error("Invalid .mspdk archive: shorter than 10-byte header prefix.");
  }
  const magic = TEXT_DECODER.decode(bytes.subarray(0, 4));
  if (magic !== "MSPK") {
    throw new Error(`Invalid .mspdk magic '${magic}'.`);
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = dv.getUint16(4, true);
  if (version !== 1) {
    throw new Error(`Unsupported .mspdk container version ${version}.`);
  }
  const headerLen = dv.getUint32(6, true);
  if (10 + headerLen > bytes.byteLength) {
    throw new Error("Corrupt .mspdk container: header length exceeds archive bounds.");
  }

  const headerJson = TEXT_DECODER.decode(bytes.subarray(10, 10 + headerLen));
  const parsed = JSON.parse(headerJson) as MspdkContainerHeader;

  const getBlob = (name: string): Uint8Array | undefined => {
    const entry = parsed.blobs[name];
    if (!entry) return undefined;
    if (entry.offset < 0 || entry.offset + entry.length > bytes.byteLength) {
      throw new Error(`Corrupt .mspdk blob range for '${name}'.`);
    }
    return bytes.subarray(entry.offset, entry.offset + entry.length);
  };

  return {
    manifest: parsed.manifest,
    blobs: parsed.blobs,
    getBlob,
    toMemoryProvider: (): MemoryPdkProvider => {
      const mslefByTrack: Record<string, Uint8Array> = {};
      const mslibByTrackCorner: Record<string, Uint8Array> = {};
      const msgdsByTrack: Record<string, Uint8Array> = {};

      for (const track of parsed.manifest.tracks) {
        const mslef = getBlob(track.mslefFile);
        if (mslef) mslefByTrack[track.id] = mslef;
        const msgds = getBlob(track.msgdsFile);
        if (msgds) msgdsByTrack[track.id] = msgds;
        for (const corner of track.corners) {
          const mslib = getBlob(corner.mslibFile);
          if (mslib) mslibByTrackCorner[`${track.id}:${corner.id}`] = mslib;
        }
      }

      return new MemoryPdkProvider({
        manifest: parsed.manifest,
        mslefByTrack,
        mslibByTrackCorner,
        msgdsByTrack,
      });
    },
  };
}
