// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/webgpu-slm — Real ModelScript RLVR Verifier Bridge.
 *
 * Bridges `WebGpuSlmTrainer.runRlvrStage()` to `@modelscript/runtime`'s
 * `SandboxedRolloutExecutor`, `detectRewardHacking`, and `certifyModalityExample`
 * to score completions across the 4-gate formal ladder under deterministic
 * fuel, memory, and wall-clock timeout bounds.
 */

import { certifyModalityExample, detectRewardHacking, SandboxedRolloutExecutor } from "@modelscript/runtime";
import type { RlvrVerifierFn, RlvrVerifierResult } from "./webgpu-trainer.js";

export interface ModelScriptRlvrVerifierOptions {
  /** Target engineering dialect (e.g. `"modelica"`, `"scad"`, `"sysml2"`). */
  dialect?: string | undefined;
  /** Optional specification symbols expected in valid completions. */
  requiredSymbols?: string[] | undefined;
  /** Wall-clock timeout ceiling per rollout in milliseconds (default: 2000). */
  timeoutMs?: number | undefined;
  /** Deterministic instruction fuel budget per rollout (default: 50_000). */
  fuelBudget?: number | undefined;
}

function inferDialect(envId: string, prompt: string): string {
  const combined = `${envId} ${prompt}`.toLowerCase();
  if (/\bscad\b|\bopenscad\b|\bcube\s*\(/.test(combined)) return "scad";
  if (/\bsysml2?\b|\bpart\s+def\b/.test(combined)) return "sysml2";
  if (/\bspice\b|\.subckt\b/.test(combined)) return "spice";
  return "modelica";
}

/**
 * Creates an `RlvrVerifierFn` backed by `SandboxedRolloutExecutor`,
 * `detectRewardHacking`, and `certifyModalityExample` across the 4-gate formal ladder.
 */
export function createModelScriptRlvrVerifier(options: ModelScriptRlvrVerifierOptions = {}): RlvrVerifierFn {
  const timeoutMs = Math.max(50, options.timeoutMs ?? 2000);
  const fuelBudget = Math.max(100, options.fuelBudget ?? 50_000);

  const executor = new SandboxedRolloutExecutor({
    defaultFuelBudget: fuelBudget,
    defaultTimeoutMs: timeoutMs,
    defaultMemoryLimitBytes: 16 * 1024 * 1024,
    circuitBreaker: {
      failureThreshold: 16,
      cooldownMs: 5_000,
      slidingWindowMs: 60_000,
      halfOpenSuccessThreshold: 1,
    },
  });

  return async (
    prompt: string,
    completion: string,
    envRef: { envId: string; version: string; seed: number },
  ): Promise<RlvrVerifierResult> => {
    const dialect = options.dialect ?? inferDialect(envRef.envId, prompt);
    const trimmedCompletion = completion.trim();

    if (trimmedCompletion.length === 0) {
      return {
        reward: 0,
        passedGates: 0,
        diagnostics: ["Empty completion failed all 4 formal gates."],
      };
    }

    const report = await executor.execute<RlvrVerifierResult>(
      {
        tenantId: `${envRef.envId}:${envRef.seed}`,
        rolloutId: `${envRef.envId}@${envRef.version}#${envRef.seed}`,
        inputPayload: completion,
        fuelBudget,
        timeoutMs,
      },
      (ctx) => {
        ctx.consumeFuel(100, "rlvr-anti-reward-hacking");
        const hackAudit = detectRewardHacking({
          source: completion,
          dialect,
          ...(options.requiredSymbols !== undefined ? { requiredSymbols: options.requiredSymbols } : {}),
        });

        ctx.consumeFuel(400, "rlvr-4gate-certify");
        const cert = certifyModalityExample({
          source: completion,
          uri: `rlvr://${envRef.envId}/${envRef.seed}.${dialect}`,
          dialect,
        });
        ctx.checkDeadline("rlvr-post-certify");

        const gates = [
          cert.formalCert.gate1GlrSyntax,
          cert.formalCert.gate2QudvUnits,
          cert.formalCert.gate3SmtFeasibility,
          cert.formalCert.gate4DaeBalance,
        ];
        let rawPassedGates = 0;
        for (let i = 0; i < gates.length; i++) {
          if (gates[i]) rawPassedGates++;
        }

        const diagnostics = [...cert.reasons, ...hackAudit.reasons];
        if (hackAudit.isRewardHacking) {
          return {
            reward: 0,
            passedGates: 0,
            diagnostics,
          };
        }

        const baseReward = rawPassedGates / 4;
        const symbolFactor =
          options.requiredSymbols && options.requiredSymbols.length > 0
            ? 0.5 + 0.5 * hackAudit.requiredSymbolCoverage
            : 1.0;

        return {
          reward: Number((baseReward * symbolFactor).toFixed(4)),
          passedGates: rawPassedGates,
          diagnostics,
        };
      },
    );

    if (!report.ok || !report.value) {
      return {
        reward: 0,
        passedGates: 0,
        diagnostics: [report.error ?? `Sandbox rollout trapped (${report.status}).`],
      };
    }

    return report.value;
  };
}
