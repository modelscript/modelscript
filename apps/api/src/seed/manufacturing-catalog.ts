// SPDX-License-Identifier: AGPL-3.0-or-later

import { getExpandedIndustrialCatalog, REFERENCE_PROCESS_PLAN } from "@modelscript/manufacturing";
import type { ModelScriptManifest } from "@modelscript/runtime";
import { createHash } from "node:crypto";
import type { LibraryDatabase } from "../database.js";

export interface SeedManufacturingSummary {
  seededCount: number;
  packages: string[];
}

/**
 * Seeds the expanded industrial manufacturing catalog (UMPs, materials, vendor machine tools,
 * and composed process plans) into the package registry and manufacturing capability index.
 * Idempotent: skips storing duplicate package versions while ensuring metadata, dist-tags,
 * and capability rows remain synchronized.
 */
export function seedManufacturingCatalog(db: LibraryDatabase): SeedManufacturingSummary {
  const rawManifests: ModelScriptManifest[] = [
    ...getExpandedIndustrialCatalog(),
    ...Object.values(REFERENCE_PROCESS_PLAN),
  ];
  const seenNames = new Set<string>();
  const manifests: ModelScriptManifest[] = [];
  for (const manifest of rawManifests) {
    if (!seenNames.has(manifest.name)) {
      seenNames.add(manifest.name);
      manifests.push(manifest);
    }
  }

  let seededCount = 0;
  const packages: string[] = [];

  for (const manifest of manifests) {
    if (!manifest.manufacturing) {
      continue;
    }

    const { id: pkgId } = db.getOrCreatePackage(manifest.name);
    db.updatePackageMeta(pkgId, {
      description: manifest.description ?? null,
      license: manifest.license ?? "AGPL-3.0-or-later",
    });

    const existingVersion = db.getPackageVersion(pkgId, manifest.version);
    if (!existingVersion) {
      const manifestJson = JSON.stringify(manifest);
      const shasum = createHash("sha256").update(manifestJson).digest("hex");
      const byteSize = Buffer.byteLength(manifestJson, "utf8");
      db.storePackageVersion(pkgId, manifest.version, "", shasum, null, byteSize, manifestJson, null, null);
      seededCount++;
      packages.push(manifest.name);
    }

    db.setDistTag(pkgId, "latest", manifest.version);
    db.upsertManufacturingCapability(manifest.name, manifest.version, manifest.manufacturing);
  }

  return { seededCount, packages };
}
