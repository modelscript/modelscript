// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildGensysCleanroomSchemas } from "../src/catalog/gensys-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "gensys",
  importMetaUrl: import.meta.url,
  buildSchemas: buildGensysCleanroomSchemas,
  description: (count) =>
    `Cleanroom DEsolver GENSYS rail multibody coupling & profile library (${count} schemas, cleanroom SVG icons, AssemblyScript WASM runtime)`,
});
