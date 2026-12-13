// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  verifyModelicaCpzHybridReach,
  verifyModelicaExternalOwnershipShape,
  verifyModelicaHybridOwnershipTggLints,
  verifyModelicaTggConfluence,
} from "../src/formal/hybrid-ownership-tgg-lints.js";

describe("Modelica Niche Formal Engines (M7827–M7829)", () => {
  // -------------------------------------------------------------------------
  // M7827: ConstrainedPolynomialZonotope Guarded Hybrid Reachability
  // -------------------------------------------------------------------------
  describe("M7827 (FORMAL_CPZ_HYBRID_BREACH)", () => {
    it("certifies multi-mode `if` switching ODE within declared min/max bounds", () => {
      const src = `
        model SafeThermostatSwitch
          Real x(min = -0.2, max = 1.2, start = 0.0);
          annotation(__modelscript(hybrid(horizon=2.0, dt=0.05)));
        equation
          if x < 1.0 then
            der(x) = 2.0;
          else
            der(x) = -1.5;
          end if;
        end SafeThermostatSwitch;
      `;
      const diags = verifyModelicaCpzHybridReach(src);
      assert.deepStrictEqual(diags, []);
    });

    it("certifies damped `when`/`reinit` bouncing ball hybrid automaton within bounds", () => {
      const src = `
        model SafeBouncingBall
          Real h(min = -0.05, max = 1.2, start = 1.0);
          Real v(start = 0.0);
          annotation(__modelscript(hybrid(horizon=1.2, dt=0.05)));
        equation
          der(h) = v;
          der(v) = -9.81;
          when h <= 0.0 then
            reinit(v, -0.7 * pre(v));
          end when;
        end SafeBouncingBall;
      `;
      const diags = verifyModelicaCpzHybridReach(src);
      assert.deepStrictEqual(diags, []);
    });

    it("certifies nonlinear multi-mode hybrid ODE via CPZ Picard reachability", () => {
      const src = `
        model SafeNonlinearHybrid
          Real x(min = 0.0, max = 1.0, start = 0.2);
          annotation(__modelscript(hybrid(horizon=1.0, dt=0.05)));
        equation
          if x < 0.7 then
            der(x) = 1.0 - 0.5 * x^2;
          else
            der(x) = -1.0 * x;
          end if;
        end SafeNonlinearHybrid;
      `;
      const diags = verifyModelicaCpzHybridReach(src);
      assert.deepStrictEqual(diags, []);
    });

    it("flags M7827 when multi-mode `if` trajectory breaches declared max before or after switch", () => {
      const src = `
        model UnsafeSwitchController
          Real x(min = -1.0, max = 0.8, start = 0.0);
          annotation(__modelscript(hybrid(horizon=1.5, dt=0.05)));
        equation
          if x < 1.0 then
            der(x) = 2.0;
          else
            der(x) = -1.0;
          end if;
        end UnsafeSwitchController;
      `;
      const diags = verifyModelicaCpzHybridReach(src);
      assert.ok(diags.length >= 1, "expected M7827 breach diagnostic");
      assert.strictEqual(diags[0]!.code, 7827);
      assert.strictEqual(diags[0]!.rule, "formal-cpz-hybrid-breach");
      assert.strictEqual(diags[0]!.severity, "warning");
      assert.ok(diags[0]!.message.includes("'x'"));
    });

    it("flags M7827 when post-`reinit` bounce gain exceeds upper max bound", () => {
      const src = `
        model EnergizedBounceBreach
          Real h(min = -0.1, max = 1.1, start = 0.8);
          Real v(start = 0.0);
          annotation(__modelscript(hybrid(horizon=1.4, dt=0.05)));
        equation
          der(h) = v;
          der(v) = -9.81;
          when h <= 0.0 then
            reinit(v, -1.6 * pre(v));
          end when;
        end EnergizedBounceBreach;
      `;
      const diags = verifyModelicaCpzHybridReach(src);
      assert.ok(diags.some((d) => d.code === 7827 && d.message.includes("'h'")));
    });

    it("flags M7827 when `when` flips discrete mode variable into runaway branch", () => {
      const src = `
        model WhenModeToggleBreach
          Real x(min = -1.0, max = 1.5, start = 0.0);
          Boolean boost(start = false);
          annotation(__modelscript(hybrid(horizon=1.5, dt=0.05)));
        equation
          if boost then
            der(x) = 4.0;
          else
            der(x) = 1.0;
          end if;
          when x >= 0.5 then
            boost = true;
          end when;
        end WhenModeToggleBreach;
      `;
      const diags = verifyModelicaCpzHybridReach(src);
      assert.ok(diags.some((d) => d.code === 7827 && d.message.includes("'x'")));
    });
  });

  // -------------------------------------------------------------------------
  // M7828: OwnershipDomain + ShapeDomain over external "C" / pointer algorithms
  // -------------------------------------------------------------------------
  describe("M7828 (FORMAL_EXTERNAL_OWNERSHIP_SHAPE)", () => {
    it("passes for clean alloc -> move -> write -> free and returned output handles", () => {
      const cleanMoveSrc = `
        function cleanExternalTransfer
          input Integer n;
          output Integer res;
        protected
          CPointer buf1;
          CPointer buf2;
        algorithm
          buf1 := malloc(n);
          buf2 := move(buf1);
          write_ptr(buf2, 42);
          free(buf2);
          res := 0;
        external "C" res = process_buf(n);
        end cleanExternalTransfer;
      `;
      assert.deepStrictEqual(verifyModelicaExternalOwnershipShape(cleanMoveSrc), []);

      const cleanReturnSrc = `
        function createExternalBuffer
          input Integer n;
          output Handle outBuf;
        algorithm
          outBuf := malloc(n);
        external "C" outBuf = c_create_buf(n);
        end createExternalBuffer;
      `;
      assert.deepStrictEqual(verifyModelicaExternalOwnershipShape(cleanReturnSrc), []);
    });

    it('flags M7828 on use-after-free and double-free in external "C" algorithm', () => {
      const src = `
        function badExternalFree
          input Integer n;
          output Integer status;
        protected
          CPointer ptr;
        algorithm
          ptr := malloc(n);
          free(ptr);
          status := deref(ptr);
          free(ptr);
        external "C" status = c_helper(n);
        end badExternalFree;
      `;
      const diags = verifyModelicaExternalOwnershipShape(src);
      assert.ok(diags.length >= 2, `expected >= 2 hazards, got ${diags.length}`);
      assert.ok(diags.every((d) => d.code === 7828 && d.severity === "error"));
      assert.ok(diags.some((d) => d.message.includes("'ptr'")));
    });

    it("flags M7828 on use-after-move in pointer algorithm", () => {
      const src = `
        function badUseAfterMove
          input Integer n;
          output Integer y;
        protected
          CPointer p;
          CPointer q;
        algorithm
          p := malloc(n);
          q := move(p);
          y := deref(p);
          free(q);
        external "C" y = c_noop(n);
        end badUseAfterMove;
      `;
      const diags = verifyModelicaExternalOwnershipShape(src);
      assert.ok(diags.some((d) => d.code === 7828 && d.message.includes("OWNERSHIP_USE_AFTER_MOVE")));
    });

    it("flags M7828 on mutable aliasing conflict and aliased external call arguments", () => {
      const src = `
        function badMutableAlias
          input Integer n;
          output Integer y;
        protected
          CPointer root;
          CPointer m1;
          CPointer m2;
        algorithm
          root := malloc(n);
          m1 := borrow_mut(root);
          m2 := borrow_mut(root);
          c_merge(m1, m2);
          end_borrow(m1);
          end_borrow(m2);
          free(root);
          y := 0;
        external "C" y = c_entry(n);
        end badMutableAlias;
      `;
      const diags = verifyModelicaExternalOwnershipShape(src);
      assert.ok(diags.some((d) => d.code === 7828 && d.message.includes("OWNERSHIP_MUT_ALIAS")));
    });

    it("flags M7828 on leaked heap allocation and branch-only free", () => {
      const leakSrc = `
        function leakedAlloc
          input Boolean flag;
          output Integer y;
        protected
          CPointer buf;
        algorithm
          buf := malloc(64);
          if flag then
            free(buf);
          else
            y := 1;
          end if;
          y := 0;
        external "C" y = c_leak_helper(flag);
        end leakedAlloc;
      `;
      const diags = verifyModelicaExternalOwnershipShape(leakSrc);
      assert.ok(diags.some((d) => d.code === 7828 && d.message.includes("OWNERSHIP_LEAK")));
    });

    it("flags M7828 on NULL pointer field dereference via ShapeDomain", () => {
      const nullDerefSrc = `
        function nullShapeDeref
          input Integer x;
          output Integer y;
        protected
          CPointer node;
        algorithm
          node := malloc(16);
          free(node);
          node := NULL;
          y := node->next;
        external "C" y = c_shape_helper(x);
        end nullShapeDeref;
      `;
      const diags = verifyModelicaExternalOwnershipShape(nullDerefSrc);
      assert.ok(diags.some((d) => d.code === 7828 && d.message.includes("'node'")));
    });
  });

  // -------------------------------------------------------------------------
  // M7829: runCPA Bidirectional Modelica<->SysML2 TGG Confluence
  // -------------------------------------------------------------------------
  describe("M7829 (FORMAL_TGG_CONFLUENCE_CONFLICT)", () => {
    it("passes for confluent TGG rules with disjoint guards, NACs, or distinct priorities", () => {
      const src = `
        model ConfluentSyncPackage
          // @SysmlSync(name="ElectricalToPart", source="ModelicaModel", target="PartDefinition", kind="electrical", priority=1)
          // @SysmlSync(name="MechanicalToPart", source="ModelicaModel", target="PartDefinition", kind="mechanical", priority=1)
          // @SysmlSync(name="ConnectorToPort", source="ModelicaConnector", target="PortDefinition", nac="ModelicaModel")
          annotation(__modelscript(tgg(name="FallbackModel", source="ModelicaModel", target="PartDefinition", priority=0)));
          Real v;
        end ConfluentSyncPackage;
      `;
      const diags = verifyModelicaTggConfluence(src);
      assert.deepStrictEqual(diags, []);
    });

    it("passes when only a single cross-language @SysmlSync rule is present", () => {
      const src = `
        model SingleRule
          // @SysmlSync(name="SingleModelRule", source="ModelicaModel", target="PartDefinition")
          Real x;
        end SingleRule;
      `;
      assert.deepStrictEqual(verifyModelicaTggConfluence(src), []);
    });

    it("flags M7829 on overlapping equal-priority rules producing different target types", () => {
      const src = `
        model OverlapSync
          // @SysmlSync(name="ModelAsPart", source="ModelicaModel", target="PartDefinition")
          // @SysmlSync(name="ModelAsConstraint", source="ModelicaModel", target="ConstraintDefinition")
          Real x;
        end OverlapSync;
      `;
      const diags = verifyModelicaTggConfluence(src);
      assert.ok(diags.length >= 1);
      assert.strictEqual(diags[0]!.code, 7829);
      assert.strictEqual(diags[0]!.rule, "formal-tgg-confluence-conflict");
      assert.strictEqual(diags[0]!.severity, "warning");
      assert.ok(diags[0]!.message.includes("ModelAsPart"));
    });

    it("flags M7829 on target collision in annotation(__modelscript(tgg=...)) rules", () => {
      const src = `
        model CollisionSync
          annotation(__modelscript(
            tgg(name="PortRuleA", source="ModelicaConnector", target="PortDefinition", bind="name"),
            tgg(name="PortRuleB", source="ModelicaConnector", target="PortDefinition", bind="name")
          ));
          Real p;
        end CollisionSync;
      `;
      const diags = verifyModelicaTggConfluence(src);
      assert.ok(diags.some((d) => d.code === 7829 && d.message.includes("PortRuleA")));
    });

    it("flags M7829 on cyclic bidirectional TGG ping-pong loop", () => {
      const src = `
        model CyclicTggSync
          // @SysmlSync(name="ModelToSysml", source="ModelicaModel", target="PartDefinition", sourceLang="modelica", targetLang="sysml2")
          // @SysmlSync(name="SysmlToModel", source="PartDefinition", target="ModelicaModel", sourceLang="sysml2", targetLang="modelica")
          Real x;
        end CyclicTggSync;
      `;
      const diags = verifyModelicaTggConfluence(src);
      assert.ok(diags.some((d) => d.code === 7829 && d.message.toLowerCase().includes("cyclic")));
    });
  });

  // -------------------------------------------------------------------------
  // Unified Entrypoint: verifyModelicaHybridOwnershipTggLints
  // -------------------------------------------------------------------------
  describe("verifyModelicaHybridOwnershipTggLints unified entrypoint", () => {
    it("collects M7827, M7828, and M7829 across a multi-class package", () => {
      const combinedSrc = `
        package CombinedVerification
          model HybridPlant
            Real x(min = -1.0, max = 0.5, start = 0.0);
            annotation(__modelscript(hybrid(horizon=1.0, dt=0.05)));
          equation
            if x < 1.0 then
              der(x) = 2.0;
            else
              der(x) = -1.0;
            end if;
          end HybridPlant;

          function ExternalMemFault
            input Integer n;
            output Integer rc;
          protected
            CPointer buf;
          algorithm
            buf := malloc(n);
            free(buf);
            rc := deref(buf);
          external "C" rc = c_fault(n);
          end ExternalMemFault;

          model SyncConflict
            // @SysmlSync(name="RuleOne", source="ModelicaModel", target="PartDefinition")
            // @SysmlSync(name="RuleTwo", source="ModelicaModel", target="ActionDefinition")
            Real y;
          end SyncConflict;
        end CombinedVerification;
      `;
      const diags = verifyModelicaHybridOwnershipTggLints(combinedSrc);
      const codes = new Set(diags.map((d) => d.code));
      assert.ok(codes.has(7827), "expected M7827 in unified results");
      assert.ok(codes.has(7828), "expected M7828 in unified results");
      assert.ok(codes.has(7829), "expected M7829 in unified results");
    });

    it("returns empty diagnostics for a standard clean Modelica model", () => {
      const cleanSrc = `
        model SimpleResistor
          Real v;
          Real i;
          parameter Real R = 10.0;
        equation
          v = i * R;
        end SimpleResistor;
      `;
      assert.deepStrictEqual(verifyModelicaHybridOwnershipTggLints(cleanSrc), []);
    });
  });
});
