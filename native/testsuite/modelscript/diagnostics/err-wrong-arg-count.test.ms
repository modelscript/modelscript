// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: Wrong argument count
function f(a: i32): i32 { return a; }
export function main(): i32 { return f(1, 2); }
