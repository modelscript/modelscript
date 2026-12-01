// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildSdlCleanroomSchemas } from "../src/catalog/sdl-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "sdl",
  importMetaUrl: import.meta.url,
  buildSchemas: buildSdlCleanroomSchemas,
  description: (count) =>
    `Cleanroom ITU-T Z.100 SDL-88 predefined sorts and telecom protocol standard library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
