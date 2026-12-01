// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildSelCleanroomSchemas } from "../src/catalog/sel-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "sel",
  importMetaUrl: import.meta.url,
  buildSchemas: buildSelCleanroomSchemas,
  description: (count) =>
    `Cleanroom SEL Relay Element & TCC standard library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
