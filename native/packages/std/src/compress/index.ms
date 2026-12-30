// SPDX-License-Identifier: AGPL-3.0-or-later
// Compression, checksum, and archive primitives barrel (`@modelscript/std/compress`):
// CRC-32 (IEEE 802.3), Adler-32 (RFC 1950), DEFLATE/INFLATE (RFC 1951),
// gzip (RFC 1952), zlib (RFC 1950), LZ4 (Frame v1.6.4), Zstandard (RFC 8878),
// streaming wrappers, POSIX USTAR tar, and PKZIP archives.
export { Crc32, crc32, crc32View } from "./crc32";
export { Adler32, adler32 } from "./adler32";
export { DEFAULT_MAX_INFLATE_BYTES, Deflate, deflateBlock, deflateRaw, inflateRaw, inflateRawWithLimit } from "./deflate";
export { Gzip, gzipCompress, gzipDecompress, gzipDecompressWithLimit } from "./gzip";
export { Zlib, zlibCompress, zlibDecompress, zlibDecompressWithLimit } from "./zlib";
export {
  Lz4,
  lz4CompressBlock,
  lz4CompressFrame,
  lz4DecompressBlock,
  lz4DecompressFrame,
  lz4DecompressFrameWithLimit,
  xxHash32,
} from "./lz4";
export { Zstd, zstdCompress, zstdDecompress, zstdDecompressWithLimit } from "./zstd";
export { DeflateEncoder, GzipDecoder, GzipEncoder, InflateDecoder, ZstdDecoder, ZstdEncoder } from "./stream";
export { TarEntry, TarReader, TarWriter } from "./tar";
export { ZipEntry, ZipReader, ZipWriter } from "./zip";
