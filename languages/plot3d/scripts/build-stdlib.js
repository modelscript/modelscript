// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildPlot3dCleanroomSchemas } from "../src/catalog/plot3d-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "plot3d",
  importMetaUrl: import.meta.url,
  buildSchemas: buildPlot3dCleanroomSchemas,
  description: (count) =>
    `Cleanroom NASA Ames PLOT3D structured CFD standard library (${count} schemas, cleanroom SVG icons, AssemblyScript WASM runtime)`,
});
