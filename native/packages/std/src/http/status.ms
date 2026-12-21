// SPDX-License-Identifier: AGPL-3.0-or-later
// HTTP/1.1 status codes and standard reason phrases (`@modelscript/std/http/status`).
import { String } from "@modelscript/std/text/string";

export function statusReason(code: i32): String {
  switch (code) {
    case 100: return String.fromCString("Continue" as usize);
    case 101: return String.fromCString("Switching Protocols" as usize);
    case 200: return String.fromCString("OK" as usize);
    case 201: return String.fromCString("Created" as usize);
    case 202: return String.fromCString("Accepted" as usize);
    case 204: return String.fromCString("No Content" as usize);
    case 301: return String.fromCString("Moved Permanently" as usize);
    case 302: return String.fromCString("Found" as usize);
    case 304: return String.fromCString("Not Modified" as usize);
    case 307: return String.fromCString("Temporary Redirect" as usize);
    case 308: return String.fromCString("Permanent Redirect" as usize);
    case 400: return String.fromCString("Bad Request" as usize);
    case 401: return String.fromCString("Unauthorized" as usize);
    case 403: return String.fromCString("Forbidden" as usize);
    case 404: return String.fromCString("Not Found" as usize);
    case 405: return String.fromCString("Method Not Allowed" as usize);
    case 408: return String.fromCString("Request Timeout" as usize);
    case 409: return String.fromCString("Conflict" as usize);
    case 413: return String.fromCString("Payload Too Large" as usize);
    case 415: return String.fromCString("Unsupported Media Type" as usize);
    case 422: return String.fromCString("Unprocessable Entity" as usize);
    case 429: return String.fromCString("Too Many Requests" as usize);
    case 500: return String.fromCString("Internal Server Error" as usize);
    case 501: return String.fromCString("Not Implemented" as usize);
    case 502: return String.fromCString("Bad Gateway" as usize);
    case 503: return String.fromCString("Service Unavailable" as usize);
    case 504: return String.fromCString("Gateway Timeout" as usize);
    default: return String.fromCString("Unknown" as usize);
  }
}

export class HttpStatus {
  static reason(code: i32): String {
    return statusReason(code);
  }

  static isValid(code: i32): bool {
    return code >= 100 && code <= 599;
  }

  static isInformational(code: i32): bool {
    return code >= 100 && code <= 199;
  }

  static isSuccess(code: i32): bool {
    return code >= 200 && code <= 299;
  }

  static isRedirect(code: i32): bool {
    return code >= 300 && code <= 399;
  }

  static isClientError(code: i32): bool {
    return code >= 400 && code <= 499;
  }

  static isServerError(code: i32): bool {
    return code >= 500 && code <= 599;
  }

  static isError(code: i32): bool {
    return code >= 400 && code <= 599;
  }
}
