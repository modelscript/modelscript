// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-copy HTTP/1.1 module barrel (`@modelscript/std/http`).
export { HttpStatus, statusReason } from "./status";
export { QueryParam, Url, UrlParts, parseQueryString, parseUrl, urlDecode, urlEncode } from "./url";
export { HttpHeader, HttpHeaders, containsCrLf } from "./headers";
export { HttpRequest, buildHttpRequest, formatHttpRequest, parseHttpRequest } from "./request";
export { HttpResponse, decodeChunkedBody, formatHttpResponse, parseHttpResponse } from "./response";
export { HttpClient, httpGet, httpPost, httpRequestOverTcp, httpRequestOverTls, httpsGet, httpsPost } from "./client";
export { HttpServer } from "./server";
export { HttpRouter, RouteContext } from "./router";
export {
  CookieOptions,
  CorsConfig,
  RateLimiter,
  corsMiddleware,
  extractBearerToken,
  formatSetCookie,
  jwtHs256Middleware,
  parseCookies,
  rateLimitMiddleware,
  securityHeadersMiddleware,
  withResponseHeader,
} from "./middleware";
export { SseEvent, SseStreamBuilder, formatSseComment, formatSseEvent } from "./sse";
export { MultipartPart, extractMultipartBoundary, parseMultipartFormData } from "./multipart";
export { WsFrame, WsOpcode, wsAcceptKey, wsDecodeFrame, wsEncodeFrame, wsEncodeFrameEx } from "./ws";
export {
  TLS_AEAD_TAG_SIZE,
  TLS_CHACHA20_POLY1305_SHA256,
  TLS_GROUP_X25519,
  TLS_MAX_CIPHERTEXT_SIZE,
  TLS_MAX_PLAINTEXT_SIZE,
  TLS_RECORD_HEADER_SIZE,
  TlsClientHandshake,
  TlsClientHello,
  TlsConfig,
  TlsContentType,
  TlsHandshakeTranscript,
  TlsKeySchedule,
  TlsRecord,
  TlsRecordCipher,
  TlsServerHandshake,
  TlsServerHello,
  TlsStream,
  TlsVersion,
  decodeTlsRecord,
  encodeTlsRecord,
} from "./tls";
export {
  H2_CONNECTION_PREFACE,
  H2_CONNECTION_PREFACE_LEN,
  H2_DEFAULT_MAX_FRAME_SIZE,
  H2_FRAME_HEADER_SIZE,
  H2_MAX_FRAME_SIZE,
  H2Flags,
  H2Frame,
  H2FrameType,
  HpackDecoder,
  HpackEncoder,
  h2DecodeFrame,
  h2EncodeFrame,
  hpackDecodeHeaders,
  hpackEncodeHeaders,
  hpackHuffmanDecode,
  hpackHuffmanEncode,
} from "./h2";
