// SPDX-License-Identifier: AGPL-3.0-or-later
import { stdBufDataPtr, stdBufLen } from "../std/text/buf";
import {
  moLspCompletions,
  moLspDefinitionAt,
  moLspDiagnostics,
  moLspExtractGraphicsJson,
  moLspExtractIconJson,
  moLspHoverAt,
  moLspSemanticTokens,
} from "../languages/modelica/lsp-service";
import { testFinish, testNew, testRun } from "../std/test/assert";

function cstrLen(p: usize): i32 {
  let n: i32 = 0;
  while (load<u8>(p + (n as usize)) != (0u8)) n += 1;
  return n;
}

function findOffset(hayPtr: usize, hayLen: i32, needlePtr: usize, needleLen: i32): i32 {
  if (needleLen <= 0 || hayLen < needleLen) return -1;
  for (let i: i32 = 0; i <= hayLen - needleLen; i += 1) {
    let ok: bool = true;
    for (let j: i32 = 0; j < needleLen; j += 1) {
      if (load<u8>(hayPtr + ((i + j) as usize)) != load<u8>(needlePtr + (j as usize))) {
        ok = false;
        break;
      }
    }
    if (ok) return i;
  }
  return -1;
}

function containsSub(hayPtr: usize, hayLen: i32, needlePtr: usize, needleLen: i32): bool {
  return findOffset(hayPtr, hayLen, needlePtr, needleLen) >= 0;
}

export function test_lsp_component_hover_def_completions_tokens(): i32 {
  let moPtr: usize = "
    connector Pin
      Real v;
      flow Real i;
    end Pin;

    model Resistor
      parameter Real R = 100.0;
      Pin p;
      Pin n;
    equation
      p.v - n.v = R * p.i;
    end Resistor;

    model Circuit
      Resistor r1(R = 220.0);
    equation
      r1.p.v = 5.0;
      r1.p.
    end Circuit;
  " as usize;
  let len: i32 = cstrLen(moPtr);

  // 1. Dotted definition resolution: cursor on `v` in `r1.p.v` -> Pin.v offset inside Pin
  let rpOff: i32 = findOffset(moPtr, len, "r1.p.v" as usize, 6);
  if (rpOff < 0) return 1;
  let defOff: i32 = moLspDefinitionAt(moPtr, len, rpOff + 5);
  let pinVOff: i32 = findOffset(moPtr, len, "Real v;" as usize, 7);
  if (defOff < pinVOff || defOff > pinVOff + 10) return 2;

  // 2. Component-level hover on `r1` and on `R` in `Resistor`
  let hovR1: usize = moLspHoverAt(moPtr, len, rpOff);
  if (!containsSub(stdBufDataPtr(hovR1), stdBufLen(hovR1), "Resistor r1" as usize, 11)) return 3;

  // 3. Chained dot completion on `r1.p.` -> should list Pin members `v` and `i`
  let dotOff: i32 = findOffset(moPtr + ((rpOff + 6) as usize), len - (rpOff + 6), "r1.p." as usize, 5);
  if (dotOff < 0) return 4;
  dotOff += rpOff + 6;
  let compB: usize = moLspCompletions(moPtr, len, dotOff + 5);
  let compP: usize = stdBufDataPtr(compB);
  let compL: i32 = stdBufLen(compB);
  if (!containsSub(compP, compL, "label" as usize, 5)) return 5;
  if (!containsSub(compP, compL, "detail" as usize, 6)) return 6;

  // 4. Semantic tokens JSON
  let tokB: usize = moLspSemanticTokens(moPtr, len);
  let tokP: usize = stdBufDataPtr(tokB);
  let tokL: i32 = stdBufLen(tokB);
  if (tokL < 20 || !containsSub(tokP, tokL, "parameter" as usize, 9)) return 7;
  return 0;
}

export function test_lsp_structured_icon_diagram_graphics(): i32 {
  let moPtr: usize = "
    model Resistor
      annotation(
        Icon(
          coordinateSystem(preserveAspectRatio = true, extent = {{-100, -100}, {100, 100}}),
          graphics = {
            Rectangle(extent = {{-70, -30}, {70, 30}}, lineColor = {0, 0, 255}, fillColor = {255, 255, 255}),
            Line(points = {{-100, 0}, {-70, 0}}, color = {0, 0, 255}),
            Text(extent = {{-60, 40}, {60, 70}})
          }
        )
      );
    end Resistor;

    model TopNet
      Resistor r1 annotation(Placement(transformation(origin = {-20, 10}, extent = {{-10, -10}, {10, 10}}, rotation = 90)));
      annotation(
        Diagram(
          coordinateSystem(extent = {{-100, -100}, {100, 100}}),
          graphics = {Ellipse(extent = {{-10, -10}, {10, 10}})}
        )
      );
    end TopNet;
  " as usize;
  let len: i32 = cstrLen(moPtr);

  let gRes: usize = moLspExtractGraphicsJson(moPtr, len, "Resistor" as usize, 8);
  let gP: usize = stdBufDataPtr(gRes);
  let gL: i32 = stdBufLen(gRes);
  if (!containsSub(gP, gL, "coordinateSystem" as usize, 16)) return 1;
  if (!containsSub(gP, gL, "Rectangle" as usize, 9)) return 2;
  if (!containsSub(gP, gL, "Line" as usize, 4)) return 3;
  if (!containsSub(gP, gL, "Text" as usize, 4)) return 4;

  let gTop: usize = moLspExtractGraphicsJson(moPtr, len, "TopNet" as usize, 6);
  let tP: usize = stdBufDataPtr(gTop);
  let tL: i32 = stdBufLen(gTop);
  if (!containsSub(tP, tL, "diagram" as usize, 7)) return 5;
  if (!containsSub(tP, tL, "Ellipse" as usize, 7)) return 6;
  if (!containsSub(tP, tL, "placement" as usize, 9)) return 7;
  if (!containsSub(tP, tL, "rotation" as usize, 8)) return 8;

  // Backward-compatible moLspExtractIconJson still includes annotations + structured fields
  let iconLegacy: usize = moLspExtractIconJson(moPtr, len, "Resistor" as usize, 8);
  if (!containsSub(stdBufDataPtr(iconLegacy), stdBufLen(iconLegacy), "annotations" as usize, 11)) return 9;
  return 0;
}

export function main(): i32 {
  let t: usize = testNew("modelica-lsp-graphics" as usize, 21);
  testRun(t, test_lsp_component_hover_def_completions_tokens(), "lsp_hover_def_comp_tokens" as usize, 25);
  testRun(t, test_lsp_structured_icon_diagram_graphics(), "lsp_structured_graphics" as usize, 23);
  return testFinish(t);
}
