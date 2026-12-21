// SPDX-License-Identifier: AGPL-3.0-or-later
// Cross-module exported overload family helper.

export struct Circle { r: i32; }
export struct Rect { w: i32; h: i32; }

export function shapeKind(c: Circle): i32 { return 1; }
export function shapeKind(r: Rect): i32 { return 2; }
