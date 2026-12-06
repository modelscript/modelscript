// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Downloads the 5 photorealistic Spark 3D Gaussian Splat `.spz` environments
// into `apps/web/public/splats/` so they are self-hosted behind Cloudflare.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const SPZ_MAGIC = 0x5053474e; // 'NGSP'

const SOURCES = [
  { id: "atrium", url: "https://sparkjs.dev/assets/splats/snow-street.spz" },
  { id: "warehouse", url: "https://sparkjs.dev/assets/splats/forge.spz" },
  { id: "office", url: "https://sparkjs.dev/assets/splats/fireplace.spz" },
  { id: "outdoors", url: "https://sparkjs.dev/assets/splats/valley.spz" },
  { id: "dark-lab", url: "https://sparkjs.dev/assets/splats/distant-igloo.spz" },
];

async function downloadAndVerify(id, url, outDir) {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to fetch ${url}: HTTP ${res.status} ${res.statusText}`);
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  const raw = gunzipSync(bytes);
  if (raw.byteLength < 16) {
    throw new Error(`${id}.spz decompressed to ${raw.byteLength} bytes (< 16)`);
  }
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const magic = view.getUint32(0, true);
  const version = view.getUint32(4, true);
  const numPoints = view.getUint32(8, true);
  if (magic !== SPZ_MAGIC) {
    throw new Error(`${id}.spz invalid SPZ magic 0x${magic.toString(16)}`);
  }
  const dest = path.join(outDir, `${id}.spz`);
  fs.writeFileSync(dest, bytes);
  console.log(
    `Synced ${id}.spz (${(bytes.byteLength / (1024 * 1024)).toFixed(2)} MB, SPZ v${version}, ${numPoints.toLocaleString()} splats)`,
  );
}

async function main() {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const outDir = path.resolve(scriptDir, "../apps/web/public/splats");
  fs.mkdirSync(outDir, { recursive: true });

  await Promise.all(SOURCES.map(({ id, url }) => downloadAndVerify(id, url, outDir)));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
