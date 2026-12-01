// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildDatcomCleanroomSchemas } from "../src/catalog/datcom-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "datcom",
  importMetaUrl: import.meta.url,
  buildSchemas: buildDatcomCleanroomSchemas,
  description: (count) =>
    `Cleanroom USAF Digital DATCOM NACA airfoil & aircraft configuration standard library (${count} schemas, AssemblyScript WASM runtime)`,
});
