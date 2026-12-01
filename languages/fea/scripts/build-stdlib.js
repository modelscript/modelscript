// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildFeaCleanroomSchemas } from "../src/catalog/fea-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "fea",
  importMetaUrl: import.meta.url,
  buildSchemas: buildFeaCleanroomSchemas,
  description: (count) =>
    `Cleanroom Abaqus & NASTRAN standard element, section, and constitutive material library (${count} schemas, cleanroom SVG icons, AssemblyScript WASM runtime)`,
});
