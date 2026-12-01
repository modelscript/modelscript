// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildSlamCleanroomSchemas } from "../src/catalog/slam-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "slam",
  importMetaUrl: import.meta.url,
  buildSchemas: buildSlamCleanroomSchemas,
  description: (count) =>
    `Cleanroom SLAM II (Pritsker & Pegden 1979) combined discrete-continuous standard library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
