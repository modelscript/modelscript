// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildCeaCleanroomSchemas } from "../src/catalog/cea-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "cea",
  importMetaUrl: import.meta.url,
  buildSchemas: buildCeaCleanroomSchemas,
  description: (count) =>
    `Cleanroom NASA CEA (RP-1311 / NIST-JANAF) thermodynamic species library (${count} species, cleanroom SVG icons, AssemblyScript WASM runtime)`,
});
