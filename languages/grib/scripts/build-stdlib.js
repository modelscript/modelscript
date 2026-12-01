// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildGribCleanroomSchemas } from "../src/catalog/grib-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "grib",
  importMetaUrl: import.meta.url,
  buildSchemas: buildGribCleanroomSchemas,
  description: (count) =>
    `Cleanroom WMO GRIB Edition 1 Table 2/3 meteorological standard library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
