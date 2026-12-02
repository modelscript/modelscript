// SPDX-License-Identifier: AGPL-3.0-or-later

import path from "path";
import { fileURLToPath } from "url";
import { createWasmParser } from "../src-gen/bindings.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe("Modelica Incremental Nested Model Edit Test", () => {
  let activeFacade: any;
  let activeParser: any;

  beforeAll(async () => {
    const modelicaWasm = path.resolve(__dirname, "../dist/parser.wasm");
    const res = await createWasmParser(modelicaWasm);
    activeFacade = res.facade;
    activeParser = res.parser;
  });

  it("should cleanly resolve syntax errors when inner model is closed with end;", () => {
    // 1. Initial valid document
    const initialCode = `model X\n\n\nend X;\n`;
    activeFacade.lastAstRoot = 0;
    const ast0 = activeFacade.parseIncremental(initialCode, 0, 0, initialCode.length, "file:///test.mo");
    expect(ast0).toBeGreaterThan(0);
    expect(activeFacade.getDiagnostics(ast0).filter((d: any) => !(d.code >= 4130 && d.code <= 4134))).toHaveLength(0);

    // 2. Insert unclosed inner model '  model Y\n'
    const insertOffset1 = initialCode.indexOf("\n\n") + 1;
    const insertText1 = "  model Y\n";
    const text2 = initialCode.slice(0, insertOffset1) + insertText1 + initialCode.slice(insertOffset1);
    const ast1 = activeFacade.parseIncremental(insertText1, insertOffset1, 0, text2.length, "file:///test.mo");
    expect(ast1).toBeGreaterThan(0);
    const diags1 = activeFacade.getDiagnostics(ast1);
    expect(diags1.length).toBeGreaterThan(0);

    // 3. Complete inner model by inserting '  end;\n'
    const insertOffset2 = insertOffset1 + insertText1.length;
    const insertText2 = "  end;\n";
    const text3 = text2.slice(0, insertOffset2) + insertText2 + text2.slice(insertOffset2);
    const ast2 = activeFacade.parseIncremental(insertText2, insertOffset2, 0, text3.length, "file:///test.mo");
    expect(ast2).toBeGreaterThan(0);
    const diags2 = activeFacade.getDiagnostics(ast2).filter((d: any) => !(d.code >= 4130 && d.code <= 4134));
    expect(diags2).toHaveLength(0);
  });

  it("should handle parseIncrementalBatch with multiple edits in arbitrary order", () => {
    const baseCode = `model X\n  Real a;\n  Real b;\nend X;\n`;
    activeFacade.lastAstRoot = 0;
    const ast0 = activeFacade.parseIncremental(baseCode, 0, 0, baseCode.length, "file:///test.mo");
    expect(activeFacade.getDiagnostics(ast0).filter((d: any) => !(d.code >= 4130 && d.code <= 4134))).toHaveLength(0);

    // Two edits: one near top, one near bottom
    const offsetA = baseCode.indexOf("Real a");
    const offsetB = baseCode.indexOf("Real b");

    // Edits passed in ascending order
    const editsAsc = [
      { text: "parameter Real a = 1.0", rangeOffset: offsetA, rangeLength: "Real a".length },
      { text: "parameter Real b = 2.0", rangeOffset: offsetB, rangeLength: "Real b".length },
    ];
    const newTotalLength =
      baseCode.length +
      (editsAsc[0].text.length - editsAsc[0].rangeLength) +
      (editsAsc[1].text.length - editsAsc[1].rangeLength);

    const astBatch = activeFacade.parseIncrementalBatch(editsAsc, newTotalLength, "file:///test.mo");
    expect(astBatch).toBeGreaterThan(0);
    const diags = activeFacade.getDiagnostics(astBatch).filter((d: any) => !(d.code >= 4130 && d.code <= 4134));
    expect(diags).toHaveLength(0);
  });

  it("should survive 12+ break/fix incremental cycles via parser.parse + loadSource without arena corruption", () => {
    const uri = "file:///sandbox/RoboticArmMultiBody.mo";
    const validCode = [
      'model RoboticArmMultiBody "2-DOF articulated robotic arm"',
      "  import SI = Modelica.Units.SI;",
      '  parameter SI.Length H_base = 0.35 "Pedestal height [m]";',
      '  parameter SI.Length L1 = 0.55 "Upper arm length [m]";',
      '  parameter SI.Length L2 = 0.45 "Forearm length [m]";',
      "  Modelica.Blocks.Sources.Sine shoulderCmd(",
      "    amplitude = 0.48,",
      "    f = 0.25,",
      '    offset = 1.30) "Shoulder sweep [rad]"',
      "    annotation(Placement(transformation(extent={{-145,30},{-125,50}})));",
      "  Modelica.Blocks.Continuous.LimPID shoulderPid(",
      "    controllerType = Modelica.Blocks.Types.SimpleController.PID,",
      "    k = 12.0,",
      "    Ti = 0.6,",
      '    yMax = 20.0) "Shoulder servo controller"',
      "    annotation(Placement(transformation(extent={{-100,30},{-80,50}})));",
      "equation",
      "  connect(shoulderCmd.y, shoulderPid.u_s);",
      "end RoboticArmMultiBody;",
      "",
    ].join("\n");

    const computeEdit = (oldStr: string, newStr: string) => {
      let start = 0;
      const minLen = Math.min(oldStr.length, newStr.length);
      while (start < minLen && oldStr[start] === newStr[start]) start++;
      let oldEnd = oldStr.length;
      let newEnd = newStr.length;
      while (oldEnd > start && newEnd > start && oldStr[oldEnd - 1] === newStr[newEnd - 1]) {
        oldEnd--;
        newEnd--;
      }
      return { start, oldEnd, newEnd };
    };

    const faults: Array<[string, string]> = [
      ["  parameter SI.Length H_base = 0.35", "  parameter SI.Length H_base = "],
      ["    amplitude = 0.48,", "    amplitude = ,"],
      ["    k = 12.0,", "    k = 12.0"],
      ["  connect(shoulderCmd.y, shoulderPid.u_s);", "  connect(shoulderCmd.y, shoulderPid.u_s;"],
      ["  import SI = Modelica.Units.SI;", "  import SI = Modelica.Units.;"],
      ["end RoboticArmMultiBody;", "end WrongName;"],
    ];

    let curTree = activeParser.parse(validCode, null, 0, 0, 0, uri);
    expect(curTree).toBeTruthy();
    activeFacade.loadSource(validCode);
    expect(curTree.rootNode.hasError).toBe(false);

    for (let cycle = 0; cycle < 12; cycle++) {
      const [target, brokenSnippet] = faults[cycle % faults.length]!;
      const brokenCode = validCode.replace(target, brokenSnippet);
      const breakEdit = computeEdit(validCode, brokenCode);

      const brokenTree = activeParser.parse(
        brokenCode,
        curTree,
        breakEdit.start,
        breakEdit.oldEnd,
        breakEdit.newEnd,
        uri,
      );
      expect(brokenTree).toBeTruthy();
      const brokenPtr = brokenTree.rootPtr ?? brokenTree.rootNode?.id ?? 0;
      expect(brokenPtr).toBeGreaterThan(0);
      activeFacade.loadSource(brokenCode);
      const brokenDiags = activeFacade.getDiagnostics(brokenPtr, 0, 0, brokenCode) ?? [];
      expect(brokenDiags.length).toBeGreaterThan(0);

      curTree.delete?.();

      const fixEdit = computeEdit(brokenCode, validCode);
      const fixedTree = activeParser.parse(validCode, brokenTree, fixEdit.start, fixEdit.oldEnd, fixEdit.newEnd, uri);
      expect(fixedTree).toBeTruthy();
      const fixedPtr = fixedTree.rootPtr ?? fixedTree.rootNode?.id ?? 0;
      expect(fixedPtr).toBeGreaterThan(0);
      activeFacade.loadSource(validCode);

      expect(fixedTree.rootNode.hasError).toBe(false);
      const fixedDiags = activeFacade.getDiagnostics(fixedPtr, 0, 0, validCode) ?? [];
      const syntaxDiags = fixedDiags.filter(
        (d: any) => !d.code || d.code === "ERROR" || d.code === 1001 || d.code === 1002,
      );
      expect(syntaxDiags).toHaveLength(0);

      brokenTree.delete?.();
      curTree = fixedTree;
    }

    curTree.delete?.();
    activeFacade.removeDocument?.(uri);
  });
});
