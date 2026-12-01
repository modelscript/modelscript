// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildChemkinCleanroomSchemas } from "../src/catalog/chemkin-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "chemkin",
  importMetaUrl: import.meta.url,
  buildSchemas: buildChemkinCleanroomSchemas,
  description: (count) =>
    `Cleanroom CHEMKIN IUPAC atomic weights & NASA-7 H2/O2/CH4 thermodynamic standard library (${count} species, cleanroom SVG icons, AssemblyScript WASM runtime)`,
});
