// SPDX-License-Identifier: AGPL-3.0-or-later
import { Error } from "./error";

export interface ThrowingCloseable {
  close(): void throws Error;
}
