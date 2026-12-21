// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-copy RFC 4180 streaming CSV reader and writer (`@modelscript/std/data/csv`).
import { String } from "@modelscript/std/text/string";
import { StringBuffer } from "@modelscript/std/text/string-buffer";
import { Vector } from "@modelscript/std/coll/vector";

function byteAt(data: u8*, idx: isize): u8 {
  unsafe {
    return data[idx];
  }
}

const BYTE_COMMA: u8 = 44u8;
const BYTE_QUOTE: u8 = 34u8;
const BYTE_CR: u8 = 13u8;
const BYTE_LF: u8 = 10u8;

export enum CsvFieldStatus {
  Field,
  EndOfRow,
  Eof,
}

export struct CsvField {
  status: CsvFieldStatus;
  raw: String;
  hasQuotes: bool;
}

function emptyView(): String {
  return String.new(0, 0);
}

function makeField(status: CsvFieldStatus, raw: String, hasQuotes: bool): CsvField {
  return CsvField {
    status: status,
    raw: raw,
    hasQuotes: hasQuotes,
  };
}

// Zero-copy streaming RFC 4180 CSV reader over a borrowed `String`.
// Supports quoted fields, escaped `""`, embedded delimiters and newlines inside quotes,
// `\r\n` / `\n` row endings, and trailing newline without producing a phantom empty row.
export class CsvReader {
  private data: u8*;
  private len: isize;
  private pos: isize;
  private delim: u8;
  private rowNum: isize;
  private pendingEmpty: bool;
  private inRow: bool;
  private scratch: StringBuffer?;

  constructor(input: String, delimiter: u8) {
    this.data = input.data;
    this.len = input.len if input.len > 0 else 0;
    this.pos = 0;
    this.delim = BYTE_COMMA if delimiter == 0u8 else delimiter;
    this.rowNum = 0;
    this.pendingEmpty = false;
    this.inRow = false;
    this.scratch = null;
  }

  rowNumber(): isize {
    return this.rowNum;
  }

  private consumeNewline(): bool {
    if (this.pos >= this.len) return false;
    let c = byteAt(this.data, this.pos);
    if (c == BYTE_CR) {
      this.pos += 1;
      if (this.pos < this.len && byteAt(this.data, this.pos) == BYTE_LF) {
        this.pos += 1;
      }
      return true;
    }
    if (c == BYTE_LF) {
      this.pos += 1;
      return true;
    }
    return false;
  }

  nextField(): CsvField {
    if (this.pos >= this.len) {
      if (this.pendingEmpty) {
        this.pendingEmpty = false;
        this.inRow = false;
        return makeField(CsvFieldStatus.EndOfRow, emptyView(), false);
      }
      return makeField(CsvFieldStatus.Eof, emptyView(), false);
    }

    if (!this.inRow) {
      this.rowNum += 1;
      this.inRow = true;
    }
    this.pendingEmpty = false;

    let start = this.pos;
    let hasQuotes = false;

    if (byteAt(this.data, this.pos) == BYTE_QUOTE) {
      hasQuotes = true;
      this.pos += 1;
      while (this.pos < this.len) {
        let c = byteAt(this.data, this.pos);
        if (c == BYTE_QUOTE) {
          if (this.pos + 1 < this.len && byteAt(this.data, this.pos + 1) == BYTE_QUOTE) {
            this.pos += 2;
          } else {
            this.pos += 1;
            break;
          }
        } else {
          this.pos += 1;
        }
      }
      let end = this.pos;
      // Advance past any trailing characters before delimiter or newline on malformed input.
      while (this.pos < this.len) {
        let c = byteAt(this.data, this.pos);
        if (c == this.delim || c == BYTE_CR || c == BYTE_LF) break;
        this.pos += 1;
      }
      let raw = String.new((this.data as usize) + (start as usize), end - start);
      if (this.pos < this.len && byteAt(this.data, this.pos) == this.delim) {
        this.pos += 1;
        this.pendingEmpty = true;
        return makeField(CsvFieldStatus.Field, raw, hasQuotes);
      }
      if (this.consumeNewline()) {
        this.inRow = false;
        return makeField(CsvFieldStatus.EndOfRow, raw, hasQuotes);
      }
      this.inRow = false;
      return makeField(CsvFieldStatus.EndOfRow, raw, hasQuotes);
    }

    // Unquoted field.
    while (this.pos < this.len) {
      let c = byteAt(this.data, this.pos);
      if (c == this.delim || c == BYTE_CR || c == BYTE_LF) break;
      this.pos += 1;
    }
    let raw = String.new((this.data as usize) + (start as usize), this.pos - start);
    if (this.pos < this.len && byteAt(this.data, this.pos) == this.delim) {
      this.pos += 1;
      this.pendingEmpty = true;
      return makeField(CsvFieldStatus.Field, raw, false);
    }
    if (this.consumeNewline()) {
      this.inRow = false;
      return makeField(CsvFieldStatus.EndOfRow, raw, false);
    }
    this.inRow = false;
    return makeField(CsvFieldStatus.EndOfRow, raw, false);
  }

  // Strips surrounding quotes (if present) and decodes doubled `""` quotes into `"`.
  // Writes decoded bytes into `out` (after clearing it) and returns `out.view()`.
  unescapeField(raw: String, out: StringBuffer): String {
    out.clear();
    if (raw.len >= 2 && byteAt(raw.data, 0) == BYTE_QUOTE && byteAt(raw.data, raw.len - 1) == BYTE_QUOTE) {
      let end = raw.len - 1;
      let i: isize = 1;
      while (i < end) {
        let c = byteAt(raw.data, i);
        if (c == BYTE_QUOTE && i + 1 < end && byteAt(raw.data, i + 1) == BYTE_QUOTE) {
          out.appendByte(BYTE_QUOTE as i32);
          i += 2;
        } else {
          out.appendByte(c as i32);
          i += 1;
        }
      }
      return out.view();
    }
    out.append(raw);
    return out.view();
  }

  private getScratch(): StringBuffer {
    let s = this.scratch;
    if (s != null) return s;
    let created = new StringBuffer(64);
    this.scratch = created;
    return created;
  }

  // Clears `out` and reads one complete row. Returns `false` at EOF.
  // Unquoted fields are pushed zero-copy; quoted fields are unescaped into an owned view.
  readRow(out: Vector<String>): bool {
    out.clear();
    let first = this.nextField();
    if (first.status == CsvFieldStatus.Eof) return false;
    if (first.hasQuotes) {
      let sb = this.getScratch();
      this.unescapeField(first.raw, sb);
      out.push(sb.toString());
    } else {
      out.push(first.raw);
    }
    if (first.status == CsvFieldStatus.EndOfRow) return true;

    while (true) {
      let f = this.nextField();
      if (f.status == CsvFieldStatus.Eof) return true;
      if (f.hasQuotes) {
        let sb = this.getScratch();
        this.unescapeField(f.raw, sb);
        out.push(sb.toString());
      } else {
        out.push(f.raw);
      }
      if (f.status == CsvFieldStatus.EndOfRow) return true;
    }
    return true;
  }
}

// RFC 4180 CSV writer targeting a `StringBuffer`.
// Automatically quotes fields containing the delimiter, `"`, `\r`, or `\n`.
export class CsvWriter {
  private out: StringBuffer;
  private delim: u8;
  private colIndex: isize;

  constructor(out: StringBuffer, delimiter: u8) {
    this.out = out;
    this.delim = BYTE_COMMA if delimiter == 0u8 else delimiter;
    this.colIndex = 0;
  }

  private needsQuoting(field: String): bool {
    for (let i: isize = 0; i < field.len; i += 1) {
      let c = byteAt(field.data, i);
      if (c == this.delim || c == BYTE_QUOTE || c == BYTE_CR || c == BYTE_LF) {
        return true;
      }
    }
    return false;
  }

  writeField(field: String): void {
    if (this.colIndex > 0) {
      this.out.appendByte(this.delim as i32);
    }
    if (this.needsQuoting(field)) {
      this.out.appendByte(BYTE_QUOTE as i32);
      for (let i: isize = 0; i < field.len; i += 1) {
        let c = byteAt(field.data, i);
        if (c == BYTE_QUOTE) {
          this.out.appendByte(BYTE_QUOTE as i32);
          this.out.appendByte(BYTE_QUOTE as i32);
        } else {
          this.out.appendByte(c as i32);
        }
      }
      this.out.appendByte(BYTE_QUOTE as i32);
    } else {
      this.out.append(field);
    }
    this.colIndex += 1;
  }

  endRow(): void {
    this.out.appendByte(BYTE_LF as i32);
    this.colIndex = 0;
  }

  writeRow(fields: String[]): void {
    for (let i: isize = 0; i < fields.len; i += 1) {
      unsafe { this.writeField(fields.data[i]); }
    }
    this.endRow();
  }

  writeRowVector(fields: Vector<String>): void {
    for (let i: isize = 0; i < fields.len; i += 1) {
      this.writeField(fields.getUnchecked(i));
    }
    this.endRow();
  }
}
