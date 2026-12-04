// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from "node:fs";
import path from "node:path";

const srcCatalogDir = path.join(process.cwd(), "src", "catalog");
const distCatalogDir = path.join(process.cwd(), "dist", "src", "catalog");

if (fs.existsSync(srcCatalogDir)) {
  const jsonFiles = fs.readdirSync(srcCatalogDir).filter((name) => name.endsWith(".json"));
  if (jsonFiles.length > 0) {
    fs.mkdirSync(distCatalogDir, { recursive: true });
    for (const file of jsonFiles) {
      fs.copyFileSync(path.join(srcCatalogDir, file), path.join(distCatalogDir, file));
    }
  }
}
