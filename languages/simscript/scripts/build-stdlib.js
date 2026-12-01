// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildSimscriptCleanroomSchemas } from "../src/catalog/simscript-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "simscript",
  importMetaUrl: import.meta.url,
  buildSchemas: buildSimscriptCleanroomSchemas,
  description: (count) =>
    `Cleanroom RAND SIMSCRIPT II.5 discrete-event simulation standard library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
