// SPDX-License-Identifier: AGPL-3.0-or-later
// M1 tests: package.mson parser (comments, trailing commas, unquoted keys,
// nested `modelscript` object fallback, nativeDeps/verify helpers) and memory mode presets.
import { arenaInit } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";
import {
  getManifestMemory,
  getManifestNativeDepAt,
  getManifestNativeDepCount,
  getManifestTarget,
  getManifestVerify,
  getPkgMemory,
  getPkgTarget,
  getPkgVerify,
  setPkgMemory,
  setPkgTarget,
  setPkgVerify,
} from "../../../packages/compiler/src/module/package";
import {
  ALLOC_FALLBACK_RC,
  MEMORY_MODE_AUTO,
  MEMORY_MODE_GC,
  MEMORY_MODE_RC,
  MEMORY_MODE_STATIC,
  applyMemoryModePreset,
  getAllocFallback,
  getMemoryMode,
  getRcCycleCollect,
  getRcReuse,
  getRegionInfer,
  getWarnPtrLaunder,
  getWarnRcCycle,
} from "../../../packages/compiler/src/passes/alloc-config";

test "mson parser handles comments, unquoted keys, and trailing commas" {
  arenaInit(16);
  let manifest: String =
    "// leading line comment { }\n" +
    "/* block comment with \"quotes\" and } brace */\n" +
    "{\n" +
    "  name: \"@acme/demo\", // inline comment\n" +
    "  target: \"wasm\", /* mid comment */\n" +
    "  memory: \"rc\",\n" +
    "  verify: \"strict\",\n" +
    "  nativeDeps: [\n" +
    "    \"sqlite3\", // trailing comma below\n" +
    "    \"zstd\",\n" +
    "  ],\n" +
    "}\n";

  if (!(getManifestTarget(manifest) == "wasm")) return 1;
  if (!(getManifestMemory(manifest) == "rc")) return 2;
  if (!(getManifestVerify(manifest) == "strict")) return 3;
  if (getManifestNativeDepCount(manifest) != 2) return 4;
  if (!(getManifestNativeDepAt(manifest, 0) == "sqlite3")) return 5;
  if (!(getManifestNativeDepAt(manifest, 1) == "zstd")) return 6;
}

test "nested modelscript object overrides top-level with fallback" {
  arenaInit(16);
  let manifest: String =
    "{\n" +
    "  \"name\": \"@acme/app\",\n" +
    "  \"target\": \"posix\",\n" +
    "  \"memory\": \"static\",\n" +
    "  \"verify\": \"infer\",\n" +
    "  \"modelscript\": {\n" +
    "    memory: \"rc\",\n" +
    "    \"nativeDeps\": {\n" +
    "      lib_foo: \"./native/foo.c\",\n" +
    "      $bar-baz: \"./native/bar.c\",\n" +
    "    },\n" +
    "  },\n" +
    "}\n";

  // `memory` comes from nested `modelscript`, while `target` and `verify` fall back to top-level.
  if (!(getManifestMemory(manifest) == "rc")) return 1;
  if (!(getManifestTarget(manifest) == "posix")) return 2;
  if (!(getManifestVerify(manifest) == "infer")) return 3;
  if (getManifestNativeDepCount(manifest) != 2) return 4;
  if (!(getManifestNativeDepAt(manifest, 0) == "lib_foo")) return 5;
  if (!(getManifestNativeDepAt(manifest, 1) == "$bar-baz")) return 6;
}

test "strict json manifest remains valid" {
  arenaInit(16);
  let json: String =
    "{\"name\":\"strict-pkg\",\"target\":\"x86_64-linux\",\"memory\":\"gc\",\"verify\":\"runtime\",\"nativeDeps\":[\"m\"]}";

  if (!(getManifestTarget(json) == "x86_64-linux")) return 1;
  if (!(getManifestMemory(json) == "gc")) return 2;
  if (!(getManifestVerify(json) == "runtime")) return 3;
  if (getManifestNativeDepCount(json) != 1) return 4;
  if (!(getManifestNativeDepAt(json, 0) == "m")) return 5;
}

test "package target, memory, and verify accessors" {
  arenaInit(16);
  setPkgTarget("posix");
  setPkgMemory("rc");
  setPkgVerify("strict");
  if (!(getPkgTarget() == "posix")) return 1;
  if (!(getPkgMemory() == "rc")) return 2;
  if (!(getPkgVerify() == "strict")) return 3;
  setPkgTarget("");
  setPkgMemory("");
  setPkgVerify("");
  if (getPkgTarget().len != 0) return 4;
  if (getPkgMemory().len != 0) return 5;
  if (getPkgVerify().len != 0) return 6;
}

test "memory mode presets configure alloc flags" {
  arenaInit(16);
  applyMemoryModePreset(MEMORY_MODE_RC);
  if (getMemoryMode() != MEMORY_MODE_RC) return 1;
  if (getAllocFallback() != ALLOC_FALLBACK_RC) return 2;
  if (!getRegionInfer()) return 3;
  if (!getRcReuse()) return 4;
  if (!getRcCycleCollect()) return 5;

  applyMemoryModePreset(MEMORY_MODE_GC);
  if (getMemoryMode() != MEMORY_MODE_GC) return 6;
  if (getAllocFallback() != ALLOC_FALLBACK_RC) return 7;

  applyMemoryModePreset(MEMORY_MODE_STATIC);
  if (getMemoryMode() != MEMORY_MODE_STATIC) return 8;
  if (!getRegionInfer()) return 9;
  if (!getWarnRcCycle()) return 10;
  if (!getWarnPtrLaunder()) return 11;

  applyMemoryModePreset(MEMORY_MODE_AUTO);
  if (getMemoryMode() != MEMORY_MODE_AUTO) return 12;
}
