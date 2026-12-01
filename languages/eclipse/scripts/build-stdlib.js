// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildEclipseCleanroomSchemas } from "../src/catalog/eclipse-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "eclipse",
  importMetaUrl: import.meta.url,
  buildSchemas: buildEclipseCleanroomSchemas,
  description: (count) =>
    `Cleanroom SLB ECLIPSE / OPM Flow standard reservoir physics library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
