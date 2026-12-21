// SPDX-License-Identifier: AGPL-3.0-or-later
// Cross-module import of an exported overload family.
import { Circle, Rect, shapeKind } from "./lib-shapes";

function checkKind(s: Circle | Rect): i32 {
  return shapeKind(s);
}

export function test_cross_module_overloads(): i32 {
  let c = Circle { r: 3 };
  let r = Rect { w: 2, h: 4 };
  if (shapeKind(c) != 1) return 1;
  if (shapeKind(r) != 2) return 2;
  if (checkKind(c) != 1) return 3;
  if (checkKind(r) != 2) return 4;
  return 0;
}
