// SPDX-License-Identifier: AGPL-3.0-or-later
// Iterator and Iterable protocols (`@modelscript/std/core/iter`).

export interface Iterator<T> {
  hasNext(): bool;
  next(): T;
}

export interface Iterable<T, It> {
  iter(): It;
}
