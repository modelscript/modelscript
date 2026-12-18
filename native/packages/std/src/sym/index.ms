// SPDX-License-Identifier: AGPL-3.0-or-later
// Symbolic operators as ordinary functions (`@modelscript/std/sym`).
//
// `connect` is not a keyword: inside an `equation { … }` block `connect(a, b);` is a plain call that the
// symbolic passes recognise by name. Importing it type-checks the arguments (both connectors must have the
// same type); calling it outside a symbolic block does nothing.

export function connect<T>(first: T, second: T): void {}
