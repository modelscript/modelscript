// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: bad-lib.ms:3:
import { bad } from "./support/bad-lib";
export function main(): i32 { return bad(); }
