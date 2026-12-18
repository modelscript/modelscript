// SPDX-License-Identifier: AGPL-3.0-or-later
// Core namespace barrel (`@modelscript/std/core`).
export { Error, ErrorKind } from "./error";
export { FnvHasher, Hasher, hashBytes, hashInteger, hashSlice } from "./hash";
export { Iterable, Iterator } from "./iter";
export { E, LN2, PI, TAU, ceil, cos, exp, floor, isNaN, log, powInteger, round, sin, sqrt, tan } from "./math";
export { abs, alignUpPowerOfTwo, clamp, growCapacity, isPowerOfTwo, max, min, nextPowerOfTwo } from "./num";
export { Add, Display, Div, Eq, Mul, Neg, Ord, Rem, Sub } from "./ops";
export { panic, panicIf, panicIfString, panicString } from "./panic";
