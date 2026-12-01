// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildIucrCifCleanroomSchemas } from "../src/catalog/iucr-cif-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "iucr-cif",
  importMetaUrl: import.meta.url,
  buildSchemas: buildIucrCifCleanroomSchemas,
  description: (count) =>
    `Cleanroom IUCr CIF 1.1 dictionary & canonical crystal standard library (${count} schemas, cleanroom SVG icons, AssemblyScript WASM runtime)`,
});
