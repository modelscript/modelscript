// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildIrig106CleanroomSchemas } from "../src/catalog/irig106-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "irig106",
  importMetaUrl: import.meta.url,
  buildSchemas: buildIrig106CleanroomSchemas,
  description: (count) =>
    `Cleanroom IRIG 106 Chapter 9 TMATS standard library (${count} schemas: TMATS groups G/T/M/P/D/C and IRIG-106 standard sync words, AssemblyScript WASM runtime)`,
});
