// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(__dirname, "..");

export function copyWasmAssets() {
  // Copy catalog json to dist
  const catalogSrc = path.join(pkgDir, "src", "catalog", "stdlibs.catalog.json");
  const catalogDist = path.join(pkgDir, "dist", "catalog", "stdlibs.catalog.json");
  if (fs.existsSync(catalogSrc)) {
    fs.mkdirSync(path.dirname(catalogDist), { recursive: true });
    fs.copyFileSync(catalogSrc, catalogDist);
  }
}

copyWasmAssets();
