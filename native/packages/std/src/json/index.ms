// SPDX-License-Identifier: AGPL-3.0-or-later
// JSON namespace barrel (`@modelscript/std/json`).
export {
  Json,
  JsonValue,
  parseJson,
  stringifyJson,
} from "./value";
export {
  JsonReader,
  JsonToken,
  JsonTokenKind,
  unescapeJsonString,
} from "./stream";
export {
  JsonPath,
  JsonQueryKind,
  JsonQueryValue,
  MAX_PATH_DEPTH,
  jsonQueryBool,
  jsonQueryCount,
  jsonQueryF64,
  jsonQueryFirst,
  jsonQueryI64,
  jsonQueryString,
  jsonQueryStrings,
  jsonQuerySumF64,
} from "./query";
