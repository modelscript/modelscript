// SPDX-License-Identifier: AGPL-3.0-or-later

import { CstDocumentSession } from "@modelscript/dsl/unparser";
import { StringWriter } from "@modelscript/dsl/utils";
import { createWasmParser } from "@modelscript/modelica/parser";
import { ArenaDAEPrinter } from "@modelscript/runtime";
import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  runModelicaFastStaticLints,
  runModelicaFormalLints,
  verifyModelicaAlgorithmCfa,
  verifyModelicaChcWhileLoops,
  verifyModelicaDdeDelayStability,
  verifyModelicaEgraphEquations,
  verifyModelicaHc4ParameterBounds,
  verifyModelicaHjiDisturbanceBarrier,
  verifyModelicaHybridWhenZeno,
  verifyModelicaSbgArrayEquations,
} from "../src/analysis/static-formal-checks.js";
import { Context } from "../src/context.js";
import { buildModelicaComponentDropEdits, parseIconCoordinateSystemFromSource } from "../src/diagram/drop-edits.js";
import { applyEditsToText, computePlacementEdits, planModelicaEditsOnSession } from "../src/diagram/edits.js";
import {
  buildFallbackClassInstance,
  maskModelicaCommentsAndStrings,
  scanModelicaClassLayout,
} from "../src/diagram/scanner.js";
import { ModelicaErrorCode } from "../src/errors.js";
import { modelicaWriteback } from "../src/writeback.js";
import { NodeFileSystem } from "./node-filesystem.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const modelicaWasm = path.resolve(__dirname, "../dist/parser.wasm");

describe("Modelica Track 2 Hardening Tests", async () => {
  const { parser } = await createWasmParser(modelicaWasm);

  it("1. treats postfix matrix transpose `'` as operator (not quoted ident) across scanner, drop-edits, and writeback, and bounds unclosed `'` at newline", () => {
    const transposeSrc = [
      "model TransposeTest",
      "  parameter Real B[2,2] = A' + (C + D)' + M[1]';",
      "  Real x;",
      "equation",
      "  x = 'quoted ident' + A';",
      "end TransposeTest;",
    ].join("\n");

    const masked = maskModelicaCommentsAndStrings(transposeSrc);
    // Transpose operators stay intact and `+ (C + D)` is NOT masked between `A'` and `D)'`
    assert.ok(masked.includes("A' + (C + D)' + M[1]'"), `Expected transpose operators unmasked:\n${masked}`);
    // Quoted identifier interior IS masked
    assert.ok(!masked.includes("quoted ident"), `Expected quoted identifier interior masked:\n${masked}`);
    assert.ok(masked.includes("'" + " ".repeat("quoted ident".length) + "'"));

    const layout = scanModelicaClassLayout(transposeSrc, "TransposeTest");
    assert.ok(layout, "Expected layout to scan cleanly despite multiple transpose operators");
    assert.strictEqual(layout!.className, "TransposeTest");
    assert.ok(layout!.components.some((c) => c.name === "B"));
    assert.ok(layout!.components.some((c) => c.name === "x"));

    // Unclosed apostrophe must stop at newline instead of swallowing the rest of the file
    const unclosedSrc = [
      "model UnclosedQuote",
      "  Real broken = 'unclosed;",
      "  Real healthy annotation(Placement(transformation(origin={10,20}, extent={{-10,-10},{10,10}})));",
      "end UnclosedQuote;",
    ].join("\n");
    const unclosedMasked = maskModelicaCommentsAndStrings(unclosedSrc);
    assert.ok(unclosedMasked.includes("Real healthy"), `Unclosed apostrophe swallowed next line:\n${unclosedMasked}`);

    // Drop-edits parseIconCoordinateSystemFromSource must not choke on transpose `'` inside Icon()
    const iconWithTranspose = `
      model TransIcon
        annotation(Icon(coordinateSystem(extent={{-100,-100},{100,100}}, initialScale=0.2),
          graphics={Polygon(points=A' + (B[1])')}));
      end TransIcon;
    `;
    const iconCoord = parseIconCoordinateSystemFromSource(iconWithTranspose);
    assert.ok(iconCoord, "Expected Icon coordinateSystem to parse despite matrix transpose `'`");
    assert.strictEqual(iconCoord!.initialScale, 0.2);

    // Writeback must handle matrix transpose `'` on RHS without swallowing `;`
    const wbDecl = "  parameter Real B[2,2] = A' + C';\n  Real nextVar = 1.0;";
    const wbRes = modelicaWriteback({
      entry: { id: 1, name: "B", kind: "Component", startOffset: 0, endOffset: wbDecl.indexOf(";") + 1 } as any,
      fullText: wbDecl,
      newValue: "transpose(A)",
    });
    assert.ok(wbRes && !Array.isArray(wbRes));
    assert.strictEqual(wbDecl.slice(wbRes.startOffset, wbRes.endOffset), "A' + C'");
  });

  it("2. parses transformation() and iconTransformation() separately without cross-contamination", () => {
    const doc = `model DualPlacement
  Modelica.Electrical.Analog.Interfaces.PositivePin p annotation(
    Placement(
      iconTransformation(origin={-100, 0}, extent={{-10,-10},{10,10}}, rotation=90),
      transformation(origin={20, 40}, extent={{-5,-5},{5,5}}, rotation=180)
    )
  );
  Modelica.Electrical.Analog.Interfaces.NegativePin n annotation(
    Placement(
      iconTransformation(origin={100, 0}, extent={{-8,-8},{8,8}}, rotation=270)
    )
  );
end DualPlacement;`;

    const ci = buildFallbackClassInstance(doc, "DualPlacement")!;
    assert.ok(ci);
    const pComp = ci.components!.find((c) => c.name === "p")!;
    const pPl = pComp.annotation!("Placement") as any;
    assert.deepStrictEqual(pPl.transformation.origin, [20, 40]);
    assert.strictEqual(pPl.transformation.rotation, 180);
    assert.deepStrictEqual(pPl.iconTransformation.origin, [-100, 0]);
    assert.strictEqual(pPl.iconTransformation.rotation, 90);

    const nComp = ci.components!.find((c) => c.name === "n")!;
    const nPl = nComp.annotation!("Placement") as any;
    assert.strictEqual(
      nPl.transformation,
      undefined,
      "iconTransformation-only Placement must not populate transformation",
    );
    assert.deepStrictEqual(nPl.iconTransformation.origin, [100, 0]);
    assert.deepStrictEqual(nPl.iconTransformation.extent, [
      [-8, -8],
      [8, 8],
    ]);
    assert.strictEqual(nPl.iconTransformation.rotation, 270);
  });

  it("3. translates screen Y-down drop coordinates to Modelica Y-up in empty-file scaffolding", () => {
    const edits = buildModelicaComponentDropEdits({
      docText: "",
      uri: "file:///test/NewCircuit.mo",
      x: 40,
      y: 30,
      classInstance: null,
      resolved: {
        className: "Modelica.Electrical.Analog.Basic.Resistor",
        baseName: "r",
      },
      compName: "r1",
      effectiveIconCoord: null,
      hasImport: false,
    });
    assert.strictEqual(edits.length, 1);
    assert.ok(
      edits[0]!.newText.includes("origin={40,-30}"),
      `Expected negated Y origin={40,-30} in scaffold:\n${edits[0]!.newText}`,
    );
  });

  it("4. preserves asymmetric local extent relative to origin when moving or rotating components", () => {
    const doc = `model AsymPivot
  Modelica.Blocks.Sources.Constant c1 annotation(
    Placement(transformation(origin={10,20}, extent={{0,-10},{40,10}}))
  );
end AsymPivot;`;
    const ci = buildFallbackClassInstance(doc, "AsymPivot")!;
    // Rotate by 90 deg at the same screen bounding box (x=10+0=10, y=-(20+10)=-30, w=40, h=20)
    const rotEdits = computePlacementEdits(doc, ci, [
      { name: "c1", x: 10, y: -30, width: 40, height: 20, rotation: 90 },
    ]);
    const rotated = applyEditsToText(doc, rotEdits);
    assert.ok(rotated.includes("origin={10,20}"), `Expected pivot origin={10,20} preserved:\n${rotated}`);
    assert.ok(rotated.includes("extent={{0,-10},{40,10}}"), `Expected asymmetric extent preserved:\n${rotated}`);
    assert.ok(rotated.includes("rotation=-90"), `Expected rotation=-90:\n${rotated}`);
  });

  it("5. produces minimal non-overlapping edits for `reconnect` and multi-action batches in planModelicaEditsOnSession", () => {
    const doc = `model ReconnectModel
  Modelica.Electrical.Analog.Basic.Resistor R1 annotation(Placement(transformation(origin={-40,0}, extent={{-10,-10},{10,10}})));
  Modelica.Electrical.Analog.Basic.Resistor R2 annotation(Placement(transformation(origin={40,0}, extent={{-10,-10},{10,10}})));
  Modelica.Electrical.Analog.Basic.Ground G1 annotation(Placement(transformation(origin={0,-40}, extent={{-10,-10},{10,10}})));
equation
  connect(R1.n, R2.p) annotation(Line(points={{-30,0},{30,0}}));
end ReconnectModel;`;

    const session = new CstDocumentSession({ uri: "file:///test/ReconnectModel.mo", text: doc, parser });
    const plan = planModelicaEditsOnSession(
      session,
      [
        { type: "move", items: [{ name: "R1", x: -70, y: -10, width: 20, height: 20 }] },
        { type: "reconnect", oldSource: "R1.n", oldTarget: "R2.p", newSource: "R1.n", newTarget: "G1.p" },
      ],
      "ReconnectModel",
    );
    assert.ok(plan, "Expected valid session edit plan");
    assert.strictEqual(plan!.hasStructural, true);

    // Verify edits are strictly sorted and non-overlapping
    for (let i = 1; i < plan!.edits.length; i++) {
      const prev = plan!.edits[i - 1]!;
      const cur = plan!.edits[i]!;
      assert.ok(
        prev.range.end.line < cur.range.start.line ||
          (prev.range.end.line === cur.range.start.line && prev.range.end.character <= cur.range.start.character),
        `Overlapping edits detected: ${JSON.stringify(plan!.edits)}`,
      );
    }

    const updated = applyEditsToText(doc, plan!.edits as any);
    assert.ok(updated.includes("origin={-60,0}"), `Expected R1 moved in:\n${updated}`);
    assert.ok(!updated.includes("connect(R1.n, R2.p)"), `Old connect must be removed:\n${updated}`);
    assert.ok(updated.includes("connect(R1.n, G1.p)"), `New connect must be inserted:\n${updated}`);
    const parsed = parser.parse(updated);
    const hasErr =
      typeof (parsed.rootNode as any).hasError === "function"
        ? (parsed.rootNode as any).hasError()
        : (parsed.rootNode as any).hasError;
    assert.strictEqual(hasErr, false, `Must parse cleanly:\n${updated}`);
  });

  it("6. enforces symbolic for-bounds, for/break intersection, and independent edge-triggered when/elsewhen in CFA", async () => {
    Context.registerParser(".mo", parser as any);
    const ctx = new Context(new NodeFileSystem());

    const cfaCode = `
      function SymbolicForNotDefinite
        input Integer n;
        output Real y;
      algorithm
        for i in 1:n loop
          y := i;
        end for;
      end SymbolicForNotDefinite;

      function BreakInForNotDefinite
        input Boolean c;
        output Real y;
      algorithm
        for i in 1:5 loop
          if c then
            break;
          end if;
          y := i;
        end for;
      end BreakInForNotDefinite;

      function WhenBranchIsolation
        input Boolean b1;
        input Boolean b2;
        output Real y;
      protected
        Real localTmp;
      algorithm
        when b1 then
          localTmp := 1.0;
          y := localTmp;
        elsewhen localTmp > 0.0 and b2 then
          y := 2.0;
        end when;
      end WhenBranchIsolation;
    `;
    const uri = "file:///test/CfaEdgeCases.mo";
    ctx.load(cfaCode, uri);
    const diags = await ctx.queryEngine.runAllLintsAsync(uri);

    const m5020Msgs = diags.filter((d: any) => d.code === 5020).map((d: any) => String(d.message));
    const m5021Msgs = diags.filter((d: any) => d.code === 5021).map((d: any) => String(d.message));

    assert.ok(
      m5020Msgs.some((m) => m.includes("SymbolicForNotDefinite")),
      `Expected M5020 for symbolic for-range 1:n, got: ${JSON.stringify(m5020Msgs)}`,
    );
    assert.ok(
      m5020Msgs.some((m) => m.includes("BreakInForNotDefinite")),
      `Expected M5020 for break before assignment in 1:5 loop, got: ${JSON.stringify(m5020Msgs)}`,
    );
    assert.ok(
      m5020Msgs.some((m) => m.includes("WhenBranchIsolation")),
      `Expected M5020 for edge-triggered when assignment of y, got: ${JSON.stringify(m5020Msgs)}`,
    );
    assert.ok(
      m5021Msgs.some((m) => m.includes("localTmp")),
      `Expected M5021 for uninitialized localTmp in elsewhen guard, got: ${JSON.stringify(m5021Msgs)}`,
    );
  });

  it("7. recognizes ConnectEquation in M4151, mixes inner/outer inStream(s), and flags M4054 when stream connector lacks flow variable", async () => {
    Context.registerParser(".mo", parser as any);
    const ctx = new Context(new NodeFileSystem());

    // M4151: connected block input should NOT emit M4151 once ConnectEquation kind is matched
    const connectLintCode = `
      block GainBlock
        input Real u;
        output Real y;
      equation
        y = 2.0 * u;
      end GainBlock;

      model ConnectedSystem
        GainBlock g1;
        GainBlock g2(u = 1.0);
      equation
        connect(g2.y, g1.u);
      end ConnectedSystem;
    `;
    const uriConn = "file:///test/ConnectLint.mo";
    ctx.load(connectLintCode, uriConn);
    const connDiags = await ctx.queryEngine.runAllLintsAsync(uriConn);
    const m4151 = connDiags.filter((d: any) => d.code === 4151);
    assert.strictEqual(m4151.length, 0, `Expected 0 M4151 for connected input g1.u, got: ${JSON.stringify(m4151)}`);

    // Stream inner/outer mixing + M4054 when flow variable is missing
    const streamCode = `
      connector FluidPort
        Real p;
        flow Real m_flow;
        stream Real h_outflow;
      end FluidPort;

      model InnerOuterStream
        inner FluidPort c1(m_flow(min=-10));
        FluidPort c2(m_flow(min=-10));
        FluidPort c3(m_flow(min=-10));
        Real h_mix;
      equation
        c1.p = 1.0;
        c1.m_flow = 1.0;
        c2.m_flow = -0.5;
        c1.h_outflow = 100.0;
        c2.h_outflow = 200.0;
        c3.h_outflow = 300.0;
        connect(c1, c2);
        connect(c1, c3);
        h_mix = inStream(c1.h_outflow);
      end InnerOuterStream;

      connector BadStreamPort
        Real p;
        stream Real h;
      end BadStreamPort;

      model BadStreamMixing
        BadStreamPort p1, p2, p3;
        Real h_mix;
      equation
        p1.p = 1.0;
        p1.h = 10.0;
        p2.h = 20.0;
        p3.h = 30.0;
        connect(p1, p2);
        connect(p1, p3);
        h_mix = inStream(p1.h);
      end BadStreamMixing;
    `;
    const uriStream = "file:///test/StreamTest.mo";
    ctx.load(streamCode, uriStream);

    const goodArena = ctx.flattenArena("InnerOuterStream", undefined, uriStream)!;
    assert.ok(goodArena);
    const outWriter = new StringWriter();
    new ArenaDAEPrinter(outWriter, goodArena, true).printDAE(goodArena);
    const printed = outWriter.toString();
    assert.ok(
      !printed.includes("inStream(") && printed.includes("$OMC$PositiveMax"),
      `Expected inner FluidPort inStream(c1.h_outflow) to expand to PositiveMax mixing:\n${printed}`,
    );

    const badArena = ctx.flattenArena("BadStreamMixing", undefined, uriStream)!;
    assert.ok(badArena);
    assert.ok(
      badArena.diagnostics.some((d) => d.code === ModelicaErrorCode.STREAM_UNBALANCED_CONNECTOR.code),
      `Expected M4054 for stream connector lacking flow variable, got: ${JSON.stringify(badArena.diagnostics)}`,
    );
  });

  it("8. verification3DOverlay evaluates real formal/safety checks instead of hardcoding isCertifiedSafe=true", () => {
    Context.registerParser(".mo", parser as any);
    const ctx = new Context(new NodeFileSystem());

    const models = `
      model UnsafePlant
        input Real d;
        Real x(min = -1.0, max = 1.0, start = 0.0);
      equation
        der(x) = -1.0 * x + 3.0 * d;
      end UnsafePlant;

      partial model PartialModel
        Real x;
      end PartialModel;

      model SafeModel
        parameter Real R(min = 1.0, max = 100.0) = 50.0;
        Real x(min = -10.0, max = 10.0, start = 2.0);
      equation
        der(x) = -x;
        annotation(__modelscript_clearance(min = 4.5));
      end SafeModel;
    `;
    const uri = "file:///test/OverlayVerify.mo";
    ctx.load(models, uri);

    const qEngine = ctx.queryEngine;
    const findClassId = (name: string) => {
      const id = qEngine.index.byName.get(name)?.[0];
      assert.ok(id !== undefined, `Expected class '${name}' to be indexed`);
      return id;
    };

    const unsafeOverlay = qEngine.toQueryDB().query<any>("verification3DOverlay", findClassId("UnsafePlant"));
    assert.strictEqual(unsafeOverlay.isCertifiedSafe, false);
    assert.strictEqual(unsafeOverlay.verdict, "violated");
    assert.ok(unsafeOverlay.worstMargin < 0, `Expected negative worstMargin, got ${unsafeOverlay.worstMargin}`);
    assert.ok(unsafeOverlay.spatialPins.length > 0 && unsafeOverlay.counterexamples.length > 0);

    const partialOverlay = qEngine.toQueryDB().query<any>("verification3DOverlay", findClassId("PartialModel"));
    assert.strictEqual(partialOverlay.isCertifiedSafe, false);
    assert.strictEqual(partialOverlay.verdict, "unknown");

    const safeOverlay = qEngine.toQueryDB().query<any>("verification3DOverlay", findClassId("SafeModel"));
    assert.strictEqual(safeOverlay.isCertifiedSafe, true);
    assert.strictEqual(safeOverlay.verdict, "passed");
    assert.ok(safeOverlay.worstMargin > 0 && safeOverlay.worstMargin <= 4.5);
  });

  it("9. static-formal-checks M7801-M7808 attach accurate line/col ranges and run < 15 ms", () => {
    Context.registerParser(".mo", parser as any);

    const cfaSrc = [
      "function CfaLineTest", // line 0
      "  input Real u;", // line 1
      "  output Real y;", // line 2
      "algorithm", // line 3
      "  y := u / 0.0;", // line 4
      "end CfaLineTest;",
    ].join("\n");
    const cfaDiags = verifyModelicaAlgorithmCfa(cfaSrc);
    assert.ok(cfaDiags.length > 0);
    assert.ok(cfaDiags[0]!.range, "M7801 diagnostic must include source range");
    assert.strictEqual(cfaDiags[0]!.range!.startPosition.row, 4);

    const sbgSrc = [
      "model SbgLineTest", // line 0
      "  Real x[4];", // line 1
      "equation", // line 2
      "  for i in 1:6 loop", // line 3
      "    x[i] = 1.0;", // line 4
      "  end for;", // line 5
      "end SbgLineTest;",
    ].join("\n");
    const sbgDiags = verifyModelicaSbgArrayEquations(sbgSrc);
    assert.ok(sbgDiags.length > 0 && sbgDiags[0]!.range);
    assert.strictEqual(sbgDiags[0]!.range!.startPosition.row, 3);

    const egraphSrc = [
      "model EgraphLineTest", // line 0
      "  Real x, y;", // line 1
      "equation", // line 2
      "  x + y = 5;", // line 3
      "  2*(x + y) = 12;", // line 4
      "end EgraphLineTest;",
    ].join("\n");
    const egraphDiags = verifyModelicaEgraphEquations(egraphSrc);
    assert.ok(egraphDiags.length > 0 && egraphDiags[0]!.range);
    assert.strictEqual(egraphDiags[0]!.range!.startPosition.row, 4);

    const hc4Src = [
      "model Hc4LineTest", // line 0
      "  parameter Real a(min=1, max=3) = 2;", // line 1
      "  parameter Real b(min=10, max=20) = a * 2;", // line 2
      "end Hc4LineTest;",
    ].join("\n");
    const hc4Diags = verifyModelicaHc4ParameterBounds(hc4Src);
    assert.ok(hc4Diags.length > 0 && hc4Diags[0]!.range);
    assert.strictEqual(hc4Diags[0]!.range!.startPosition.row, 2);

    const ddeSrc = [
      "model DdeLineTest", // line 0
      "  Real x;", // line 1
      "equation", // line 2
      "  der(x) = -2.0 * delay(x, 1.0);", // line 3
      "end DdeLineTest;",
    ].join("\n");
    const ddeDiags = verifyModelicaDdeDelayStability(ddeSrc);
    assert.ok(ddeDiags.length > 0 && ddeDiags[0]!.range);
    assert.strictEqual(ddeDiags[0]!.range!.startPosition.row, 3);

    const hybridSrc = [
      "model HybridLineTest", // line 0
      "  Real h(start = 1.0);", // line 1
      "equation", // line 2
      "  der(h) = -1.0;", // line 3
      "  when h <= 0.0 then", // line 4
      "    reinit(h, -0.5);", // line 5
      "    reinit(h, -abs(0.5));", // line 6 (nested parens!)
      "  end when;", // line 7
      "end HybridLineTest;",
    ].join("\n");
    const hybridDiags = verifyModelicaHybridWhenZeno(hybridSrc);
    assert.ok(hybridDiags.some((d) => d.message.includes("Zeno") && d.range?.startPosition.row === 5));
    assert.ok(hybridDiags.some((d) => d.message.includes("conflicting reinit") && d.range?.startPosition.row === 6));

    const chcSrc = [
      "function ChcLineTest", // line 0
      "  output Integer y;", // line 1
      "algorithm", // line 2
      "  y := 0;", // line 3
      "  while true loop", // line 4
      "    y := y + 1;", // line 5
      "  end while;", // line 6
      "end ChcLineTest;",
    ].join("\n");
    const chcDiags = verifyModelicaChcWhileLoops(chcSrc);
    assert.ok(chcDiags.length > 0 && chcDiags[0]!.range);
    assert.strictEqual(chcDiags[0]!.range!.startPosition.row, 4);

    const hjiSrc = [
      "model HjiLineTest", // line 0
      "  input Real d;", // line 1
      "  Real x(min = -1.0, max = 1.0);", // line 2
      "equation", // line 3
      "  der(x) = -1.0 * x + 3.0 * d;", // line 4
      "end HjiLineTest;",
    ].join("\n");
    const hjiDiags = verifyModelicaHjiDisturbanceBarrier(hjiSrc, 1.0);
    assert.ok(hjiDiags.length > 0 && hjiDiags[0]!.range);
    assert.strictEqual(hjiDiags[0]!.range!.startPosition.row, 4);

    // Benchmark clean fast static lints < 15 ms
    const cleanSrc = `
      model CleanBench
        parameter Real R(min=1, max=100) = 50;
        Real v(min=-10, max=10, start=1);
        Real T[4];
      equation
        der(v) = -v;
        for i in 1:4 loop
          T[i] = 300.0;
        end for;
      end CleanBench;
    `;
    const t0 = performance.now();
    const cleanFast = runModelicaFastStaticLints(cleanSrc);
    const dt = performance.now() - t0;
    assert.strictEqual(cleanFast.length, 0);
    assert.ok(dt < 15, `Expected runModelicaFastStaticLints < 15 ms, took ${dt.toFixed(2)} ms`);
    assert.strictEqual(runModelicaFormalLints(cleanSrc).length, 0);
  });
});
