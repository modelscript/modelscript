// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildAptCleanroomSchemas } from "../src/catalog/apt-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "apt",
  importMetaUrl: import.meta.url,
  buildSchemas: buildAptCleanroomSchemas,
  description: (count) =>
    `Cleanroom MIT APT III / ISO 4342 CNC standard library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
