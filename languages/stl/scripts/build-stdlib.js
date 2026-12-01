// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildStlCleanroomSchemas } from "../src/catalog/stl-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "stl",
  importMetaUrl: import.meta.url,
  buildSchemas: buildStlCleanroomSchemas,
  description: (count) =>
    `Cleanroom 3D Systems STL analytical primitive standard library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
