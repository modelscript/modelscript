// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildHdf4CleanroomSchemas } from "../src/catalog/hdf4-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "hdf4",
  importMetaUrl: import.meta.url,
  buildSchemas: buildHdf4CleanroomSchemas,
  description: (count) =>
    `Cleanroom NCSA HDF4 & NASA EOS-HDF standard library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
