// SPDX-License-Identifier: AGPL-3.0-or-later
// Internationalization namespace barrel (`@modelscript/std/i18n`).
export { Locale } from "./locale";
export { NumberFormatter } from "./format";
export { Collator } from "./collator";
export {
  PluralCategory,
  isRtlLanguage,
  selectPluralCategory,
  wrapBidiIsolate,
} from "./plural";
