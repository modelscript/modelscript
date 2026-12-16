// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  flattenWithMsx,
  isMsxEngineEnabled,
  lintWithMsx,
  resolveMsxModelicaPaths,
  simWithMsx,
} from "../src/lib/msx-modelica-bridge.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");
const bouncingBallMo = path.join(repoRoot, "languages/modelica/tests/benchmark/BouncingBall/BouncingBall.mo");

describe("msx-modelica-bridge", () => {
  it("resolves @modelscript/compiler native C99 and WASM runner paths", () => {
    const paths = resolveMsxModelicaPaths();
    assert.ok(paths.nativeBinaryPath.endsWith("modelica_cli_c99"));
    assert.ok(paths.runWasmPath.endsWith("run-wasm.mjs"));
    assert.ok(paths.cliWasmPath.endsWith("modelica_cli.wasm"));
  });

  it("gates msx engine via --engine=msx or MODELSCRIPT_ENGINE=msx while keeping legacy default", () => {
    const prevEnv = process.env["MODELSCRIPT_ENGINE"];
    try {
      delete process.env["MODELSCRIPT_ENGINE"];
      assert.equal(isMsxEngineEnabled(undefined), false);
      assert.equal(isMsxEngineEnabled("legacy"), false);
      assert.equal(isMsxEngineEnabled("js"), false);
      assert.equal(isMsxEngineEnabled("msx"), true);

      process.env["MODELSCRIPT_ENGINE"] = "msx";
      assert.equal(isMsxEngineEnabled(undefined), true);
      assert.equal(isMsxEngineEnabled("legacy"), true);
      assert.equal(isMsxEngineEnabled("js"), true);
      assert.equal(isMsxEngineEnabled("wasm"), false);
    } finally {
      if (prevEnv === undefined) {
        delete process.env["MODELSCRIPT_ENGINE"];
      } else {
        process.env["MODELSCRIPT_ENGINE"] = prevEnv;
      }
    }
  });

  it("flattens, lints, and simulates BouncingBall.mo via C99 and WASM fallback", () => {
    const flatC99 = flattenWithMsx(bouncingBallMo, "BouncingBall");
    assert.equal(flatC99.engineUsed, "c99");
    assert.ok(flatC99.stdout.includes("der(h) = v;"));

    const lintC99 = lintWithMsx(bouncingBallMo, "BouncingBall");
    assert.equal(lintC99.ok, true);
    assert.equal(lintC99.diagnostics.length, 0);

    const simC99 = simWithMsx(bouncingBallMo, "BouncingBall", { csv: true, stopTime: 1.0, steps: 4 });
    assert.equal(simC99.ok, true);
    assert.ok(simC99.stdout.startsWith("time,h,v"));

    const flatWasm = flattenWithMsx(bouncingBallMo, "BouncingBall", { forceWasm: true });
    assert.equal(flatWasm.engineUsed, "wasm");
    assert.ok(flatWasm.stdout.includes("der(h) = v;"));
  });
});
