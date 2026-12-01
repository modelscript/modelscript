// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildGamsCleanroomSchemas } from "../src/catalog/gams-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "gams",
  importMetaUrl: import.meta.url,
  buildSchemas: buildGamsCleanroomSchemas,
  description: (count) =>
    `Cleanroom GAMS intrinsic set/math operators and GAMSlib archetypes (${count} schemas, SVG block icons, AssemblyScript WASM runtime)`,
});
