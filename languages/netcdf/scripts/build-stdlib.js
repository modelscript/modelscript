// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildNetcdfCleanroomSchemas } from "../src/catalog/netcdf-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "netcdf",
  importMetaUrl: import.meta.url,
  buildSchemas: buildNetcdfCleanroomSchemas,
  description: (count) =>
    `Cleanroom Unidata NetCDF Classic & CF-1.x standard library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
