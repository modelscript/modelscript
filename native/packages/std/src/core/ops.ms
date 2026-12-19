// SPDX-License-Identifier: AGPL-3.0-or-later
// Operator overloading and formatting interfaces (`@modelscript/std/core/ops`).
import { String } from "@modelscript/std/text/string";

export interface Add<Rhs, Out> {
  add(rhs: Rhs): Out;
}

export interface Sub<Rhs, Out> {
  sub(rhs: Rhs): Out;
}

export interface Mul<Rhs, Out> {
  mul(rhs: Rhs): Out;
}

export interface Div<Rhs, Out> {
  div(rhs: Rhs): Out;
}

export interface Rem<Rhs, Out> {
  rem(rhs: Rhs): Out;
}

export interface Neg<Out> {
  neg(): Out;
}

export interface Eq<Rhs> {
  equals(other: Rhs): bool;
}

export interface Ord<Rhs> {
  compare(other: Rhs): i32;
}

export interface Display {
  toString(): String;
}

export interface Send {}

export interface Sync {}
