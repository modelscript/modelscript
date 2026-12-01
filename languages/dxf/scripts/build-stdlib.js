// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildDxfCleanroomSchemas } from "../src/catalog/dxf-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "dxf",
  importMetaUrl: import.meta.url,
  buildSchemas: buildDxfCleanroomSchemas,
  description: (count) =>
    `Cleanroom AutoCAD DXF standard entity library (${count} schemas, ACI/layer presets, cleanroom SVG icons, AssemblyScript WASM geometry kernel)`,
});
