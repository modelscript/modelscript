// SPDX-License-Identifier: AGPL-3.0-or-later
// Locale-aware message catalog with fallback resolution, parameter interpolation,
// and CLDR cardinal pluralization (`@modelscript/std/i18n/catalog`).
import { Vector } from "@modelscript/std/coll/vector";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { Locale } from "./locale";
import { PluralCategory, selectPluralCategory } from "./plural";

function cstr(ptr: u8*): String {
  return String.fromCString(ptr as usize);
}

function byteAt(s: String, idx: isize): u8 {
  unsafe {
    return s.data[idx];
  }
}

export struct MessageParam {
  key: String;
  value: String;

  new(key: String, value: String): MessageParam {
    return MessageParam { key: key, value: value };
  }
}

struct CatalogEntry {
  localeTag: String;
  key: String;
  category: i32; // -1 for plain message, 0..5 for PluralCategory
  template: String;
}

function normalizeTag(localeTag: String): String {
  return Locale.parse(localeTag).toString();
}

function findParamValue(params: Vector<MessageParam>, key: String): isize {
  for (let i: isize = 0; i < params.len; i += 1) {
    if (params.get(i).key.equals(key)) {
      return i;
    }
  }
  return -1;
}

function interpolateTemplate(
  template: String,
  params: Vector<MessageParam>,
  hasCount: bool,
  count: i64,
): String {
  let out = new ByteBuffer(template.len + 16);
  let i: isize = 0;
  let n = template.len;
  let countKey = cstr("count" as u8*);
  while (i < n) {
    let ch = byteAt(template, i);
    if (ch == 123u8) { // '{'
      let close = i + 1;
      while (close < n && byteAt(template, close) != 125u8 && byteAt(template, close) != 123u8) {
        close += 1;
      }
      if (close < n && byteAt(template, close) == 125u8 && close > i + 1) {
        let placeholder = template.slice(i + 1, close);
        let pIdx = findParamValue(params, placeholder);
        if (pIdx >= 0) {
          out.writeView(params.get(pIdx).value);
        } else if (hasCount && placeholder.equals(countKey)) {
          out.writeDecimalI64(count);
        } else {
          out.writeView(template.slice(i, close + 1));
        }
        i = close + 1;
        continue;
      }
    }
    out.writeByte(ch as i32);
    i += 1;
  }
  return out.toView();
}

export class MessageCatalog {
  private entries: Vector<CatalogEntry>;

  constructor() {
    this.entries = new Vector<CatalogEntry>(16);
  }

  private putEntry(normTag: String, key: String, category: i32, template: String): void {
    for (let i: isize = 0; i < this.entries.len; i += 1) {
      let e = this.entries.get(i);
      if (e.category == category && e.localeTag.equals(normTag) && e.key.equals(key)) {
        this.entries.set(i, CatalogEntry {
          localeTag: normTag,
          key: key,
          category: category,
          template: template,
        });
        return;
      }
    }
    this.entries.push(CatalogEntry {
      localeTag: normTag,
      key: key,
      category: category,
      template: template,
    });
  }

  private findEntry(normTag: String, key: String, category: i32): isize {
    if (normTag.len <= 0) return -1;
    for (let i: isize = 0; i < this.entries.len; i += 1) {
      let e = this.entries.get(i);
      if (e.category == category && e.localeTag.equals(normTag) && e.key.equals(key)) {
        return i;
      }
    }
    return -1;
  }

  set(localeTag: String, key: String, template: String): void {
    this.putEntry(normalizeTag(localeTag), key, -1, template);
  }

  setPlural(localeTag: String, key: String, category: PluralCategory, template: String): void {
    this.putEntry(normalizeTag(localeTag), key, category as i32, template);
  }

  // Resolves `lang-Script-REGION` / `lang-REGION` -> `lang` -> `"en"` -> raw `key`.
  translate(locale: Locale, key: String): String {
    let fullTag = locale.toString();
    let idx = this.findEntry(fullTag, key, -1);
    if (idx >= 0) return this.entries.get(idx).template;

    if (locale.language.len > 0 && !locale.language.equals(fullTag)) {
      idx = this.findEntry(locale.language, key, -1);
      if (idx >= 0) return this.entries.get(idx).template;
    }

    let enTag = cstr("en" as u8*);
    if (!locale.language.equals(enTag)) {
      idx = this.findEntry(enTag, key, -1);
      if (idx >= 0) return this.entries.get(idx).template;
    }

    return key;
  }

  format(locale: Locale, key: String, params: Vector<MessageParam>): String {
    let template = this.translate(locale, key);
    return interpolateTemplate(template, params, false, 0 as i64);
  }

  private lookupPluralForTag(tag: String, key: String, cat: PluralCategory): isize {
    let idx = this.findEntry(tag, key, cat as i32);
    if (idx >= 0) return idx;
    if (cat != PluralCategory.Other) {
      return this.findEntry(tag, key, PluralCategory.Other as i32);
    }
    return -1;
  }

  formatPlural(locale: Locale, key: String, count: i64, params: Vector<MessageParam>): String {
    let cat = selectPluralCategory(locale.language, count);
    let fullTag = locale.toString();
    let idx = this.lookupPluralForTag(fullTag, key, cat);
    if (idx < 0 && locale.language.len > 0 && !locale.language.equals(fullTag)) {
      idx = this.lookupPluralForTag(locale.language, key, cat);
    }
    if (idx < 0) {
      let enTag = cstr("en" as u8*);
      if (!locale.language.equals(enTag)) {
        let enCat = selectPluralCategory(enTag, count);
        idx = this.lookupPluralForTag(enTag, key, enCat);
      }
    }
    let template = this.entries.get(idx).template if idx >= 0 else this.translate(locale, key);
    return interpolateTemplate(template, params, true, count);
  }
}
