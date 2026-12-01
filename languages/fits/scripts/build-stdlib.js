// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildFitsCleanroomSchemas } from "../src/catalog/fits-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "fits",
  importMetaUrl: import.meta.url,
  buildSchemas: buildFitsCleanroomSchemas,
  description: (count) =>
    `Cleanroom NASA/IAU FITS 4.0 mandatory & WCS astrometry standard library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
