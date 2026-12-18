// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: Type mismatch
enum Color { Red = 0, Blue = 1 }
enum Shape { Circle = 0, Square = 1 }
export function main(): i32 {
  let c: Color = Shape.Circle;
  return c;
}
