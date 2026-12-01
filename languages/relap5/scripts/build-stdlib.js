// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildRelap5CleanroomSchemas } from "../src/catalog/relap5-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "relap5",
  importMetaUrl: import.meta.url,
  buildSchemas: buildRelap5CleanroomSchemas,
  description: (count) =>
    `Cleanroom US NRC RELAP5 thermal-hydraulics & reactor kinetics standard library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
