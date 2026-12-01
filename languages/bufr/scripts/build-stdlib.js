// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildBufrCleanroomSchemas } from "../src/catalog/bufr-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "bufr",
  importMetaUrl: import.meta.url,
  buildSchemas: buildBufrCleanroomSchemas,
  description: (count) =>
    `Cleanroom WMO FM 94 BUFR Table B/D meteorological descriptor standard library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
