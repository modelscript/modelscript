// SPDX-License-Identifier: AGPL-3.0-or-later
// Iterator and Iterable protocols (`@modelscript/std/core/iter`).

export interface Iterator<T> {
  next(): T?;
}

export interface Iterable<T, It> {
  iter(): It;
}

// Explicit tagged step union for iterator protocols that distinguish done vs yielded value.
export enum IterStep<T> {
  Done,
  Yield(T),
}
