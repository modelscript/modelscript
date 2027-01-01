// SPDX-License-Identifier: AGPL-3.0-or-later
// On-demand Safetensors weight streamer (reads only header into RAM, streams tensor slices via pread).

import fs from "node:fs";

export function openSafetensorsIndexed(filePath) {
  const fd = fs.openSync(filePath, "r");
  try {
    const lenBuf = Buffer.alloc(8);
    const nRead = fs.readSync(fd, lenBuf, 0, 8, 0);
    if (nRead !== 8) throw new Error("Truncated safetensors header length");
    const headerLen = Number(lenBuf.readBigUInt64LE(0));
    const headerBuf = Buffer.alloc(headerLen);
    const hRead = fs.readSync(fd, headerBuf, 0, headerLen, 8);
    if (hRead !== headerLen) throw new Error("Truncated safetensors JSON header");
    const header = JSON.parse(headerBuf.toString("utf8"));
    const dataBase = 8 + headerLen;
    const tensors = new Map();
    for (const [name, meta] of Object.entries(header)) {
      if (name === "__metadata__") continue;
      tensors.set(name, {
        dtype: meta.dtype,
        shape: meta.shape,
        start: meta.data_offsets[0],
        end: meta.data_offsets[1],
        byteLen: meta.data_offsets[1] - meta.data_offsets[0],
      });
    }
    return {
      headerLen,
      dataBase,
      tensors,
      readTensorSlice(name) {
        const info = tensors.get(name);
        if (!info) throw new Error(`Tensor not found in safetensors: ${name}`);
        const buf = Buffer.alloc(info.byteLen);
        const got = fs.readSync(fd, buf, 0, info.byteLen, dataBase + info.start);
        if (got !== info.byteLen) throw new Error(`Short read for tensor '${name}': ${got}/${info.byteLen}`);
        return buf;
      },
      close() {
        fs.closeSync(fd);
      },
    };
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
}
