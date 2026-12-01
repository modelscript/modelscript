// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseApdl, parseApdlWithWasm, splitApdlFields } from "../src/parser/index.js";
import { evaluateApdlExpression, expandApdlMacros } from "../src/solver/index.js";

describe("APDL Parser & Macro Expander", () => {
  it("parses processors, commands, comments, and inline $ separators", () => {
    const src = `
! Cantilever beam model
/TITLE, Cantilever Beam Test
/UNITS, SI
/PREP7
ET, 1, BEAM188 ! 3D beam element
MP, EX, 1, 210e9 $ MP, PRXY, 1, 0.3
SECTYPE, 1, BEAM, RECT
SECDATA, 0.05, 0.10
K, 1, 0, 0, 0
K, 2, 2.0, 0, 0
L, 1, 2
ESIZE, , 4
LMESH, ALL
FINISH
/SOLU
ANTYPE, STATIC
D, 1, ALL, 0
F, 5, FY, -1000
SOLVE
FINISH
/POST1
PRNSOL, U, COMP
FINISH
`;
    const deck = parseApdl(src);
    assert.strictEqual(deck.title, "Cantilever Beam Test");
    assert.strictEqual(deck.units, "SI");
    assert.strictEqual(deck.syntaxErrors.length, 0);

    const procs = deck.statements.filter((s) => s.kind === "processor").map((s) => s.processor);
    assert.deepStrictEqual(procs, ["PREP7", "BEGIN", "SOLU", "BEGIN", "POST1", "BEGIN"]);

    const esize = deck.statements.find((s) => s.kind === "command" && s.command === "ESIZE");
    assert.ok(esize && esize.kind === "command");
    assert.deepStrictEqual(esize.args, ["", "4"]);
  });

  it("parses parametric macros (*SET, *DIM, *DO/*ENDDO, *IF/*ELSE/*ENDIF, *GET, param = expr)", () => {
    const src = `
*SET, NSEG, 5
L = 2.0
DX = L / NSEG
*DIM, XCOORD, ARRAY, NSEG
/PREP7
ET, 1, LINK180
MP, EX, 1, 200e9
R, 1, 1e-4
*DO, I, 1, NSEG + 1, 1
  N, I, (I - 1) * DX, 0, 0
  *IF, I, LE, NSEG, THEN
    XCOORD(I) = (I - 1) * DX
  *ELSE
    LAST_NODE = I
  *ENDIF
*ENDDO
*DO, I, 1, NSEG, 1
  E, I, I + 1
*ENDDO
*GET, NCNT, NODE, 0, COUNT
*GET, ECNT, ELEM, 0, COUNT
FINISH
`;
    const deck = parseApdl(src);
    assert.strictEqual(deck.syntaxErrors.length, 0);

    const model = expandApdlMacros(deck);
    assert.strictEqual(model.parameters.get("NSEG"), 5);
    assert.strictEqual(model.parameters.get("DX"), 0.4);
    assert.strictEqual(model.parameters.get("LAST_NODE"), 6);
    assert.strictEqual(model.parameters.get("NCNT"), 6);
    assert.strictEqual(model.parameters.get("ECNT"), 5);
    assert.strictEqual(model.nodes.size, 6);
    assert.strictEqual(model.elements.size, 5);
    assert.strictEqual(model.arrays.get("XCOORD")?.[4], 1.6);
  });

  it("evaluates arithmetic expressions with operator precedence and APDL math functions", () => {
    const params = new Map<string, number>([
      ["A", 3],
      ["B", 4],
    ]);
    assert.strictEqual(evaluateApdlExpression("A + B * 2", params), 11);
    assert.strictEqual(evaluateApdlExpression("(A + B) * 2", params), 14);
    assert.strictEqual(evaluateApdlExpression("SQRT(A**2 + B**2)", params), 5);
    assert.ok(Math.abs(evaluateApdlExpression("SIN(PI / 2)", params) - 1) < 1e-12);
    assert.strictEqual(evaluateApdlExpression("-A + 10", params), 7);
  });

  it("splits comma fields while preserving parenthesized expressions and quotes", () => {
    assert.deepStrictEqual(splitApdlFields("N, I, (I-1)*DX, SIN(PI/2), 0"), ["N", "I", "(I-1)*DX", "SIN(PI/2)", "0"]);
  });

  it("detects syntax errors and parses with native WASM GLR parser", () => {
    const valid = `/PREP7\nET, 1, BEAM188\nL = 2.5\nMP, EX, 1, 210e9\nFINISH\n`;
    const { deck, wasmSyntaxErrors } = parseApdlWithWasm(valid);
    assert.strictEqual(deck.syntaxErrors.length, 0);
    assert.strictEqual(wasmSyntaxErrors.length, 0);

    const broken = `L = (1 + 2\nX = \n`;
    const badDeck = parseApdl(broken);
    assert.ok(badDeck.syntaxErrors.length >= 2);
  });

  it("ignores C***/c*** comments and *VWRITE Fortran format lines without APDL1001 errors", () => {
    const src = `
/PREP7
C***      UPPERCASE LEGACY COMMENT, WITH COMMAS & (UNBALANCED PAREN
c***      lowercase legacy comment $ not a command
/COM,     Comment text with (unmatched paren
*DIM, LABEL, CHAR, 2
*DIM, VALUE, , 2, 3
*VWRITE, LABEL(1), VALUE(1,1), VALUE(1,2), VALUE(1,3)
(1X,A8,'   ',F10.1,'  ',F10.1,'   ',1F5.3)
*MWRITE, VALUE(1,1)
! comment before format line
(2F10.4)
FINISH
`;
    const deck = parseApdl(src);
    assert.strictEqual(deck.syntaxErrors.length, 0, `Unexpected syntax errors: ${JSON.stringify(deck.syntaxErrors)}`);
    const commands = deck.statements.filter((s) => s.kind === "command").map((s) => s.command);
    assert.ok(commands.includes("*VWRITE"));
    assert.ok(commands.includes("*MWRITE"));
    assert.ok(commands.includes("/COM"));
  });

  it("expands EGEN element generation and D/F node range BCs (NODE..NEND step NINC)", () => {
    const src = `
/PREP7
ET, 1, LINK180
MP, EX, 1, 30e6
SECTYPE, 1, LINK
SECDATA, 1
N, 1, 0, 0, 0
N, 2, 0, 4, 0
N, 3, 0, 7, 0
N, 4, 0, 10, 0
E, 1, 2
EGEN, 3, 1, 1
D, 1, ALL, , , 4, 3
F, 2, FY, -500, , 3, 1
FINISH
`;
    const model = expandApdlMacros(src);
    assert.strictEqual(model.elements.size, 3);
    assert.deepStrictEqual(model.elements.get(1)?.nodes, [1, 2]);
    assert.deepStrictEqual(model.elements.get(2)?.nodes, [2, 3]);
    assert.deepStrictEqual(model.elements.get(3)?.nodes, [3, 4]);
    assert.deepStrictEqual(
      model.constraints.map((c) => [c.node, c.dof, c.value]),
      [
        [1, "ALL", 0],
        [4, "ALL", 0],
      ],
    );
    assert.deepStrictEqual(
      model.forces.map((f) => [f.node, f.dof, f.value]),
      [
        [2, "FY", -500],
        [3, "FY", -500],
      ],
    );

    // Multi-element pattern with IEL1..IEL2, IEINC and MINC/SINC
    const multi = `
/PREP7
ET, 1, LINK180
N, 1, 0, 0, 0
N, 2, 1, 0, 0
N, 3, 2, 0, 0
N, 4, 3, 0, 0
N, 5, 4, 0, 0
N, 6, 5, 0, 0
E, 1, 2
E, 2, 3
EGEN, 2, 2, 1, 2, 1, 1, 0, 0, 0, 1
D, 1, UX, 0, , 6, 5, UY
FINISH
`;
    const multiModel = expandApdlMacros(multi);
    assert.strictEqual(multiModel.elements.size, 4);
    assert.deepStrictEqual(multiModel.elements.get(3)?.nodes, [3, 4]);
    assert.strictEqual(multiModel.elements.get(3)?.matId, 2);
    assert.strictEqual(multiModel.elements.get(3)?.secId, 2);
    assert.deepStrictEqual(multiModel.elements.get(4)?.nodes, [4, 5]);
    assert.strictEqual(multiModel.constraints.length, 4); // nodes 1,6 x (UX,UY)
  });
});
