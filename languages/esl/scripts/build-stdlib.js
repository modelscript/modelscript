// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildEslCleanroomSchemas } from "../src/catalog/esl-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "esl",
  importMetaUrl: import.meta.url,
  buildSchemas: buildEslCleanroomSchemas,
  description: (count) =>
    `Cleanroom ESA ESL aerospace & control standard library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
