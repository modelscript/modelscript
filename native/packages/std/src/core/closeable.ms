// SPDX-License-Identifier: AGPL-3.0-or-later

export interface Closeable {
  close(): void;
}
export interface MustClose extends Closeable {}
