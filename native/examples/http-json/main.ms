// SPDX-License-Identifier: AGPL-3.0-or-later
// Builds and parses a JSON payload with @modelscript/std/json and formats an HTTP/1.1 response.
import { Json, JsonValue } from "@modelscript/std/json";
import { HttpHeader, HttpResponse, formatHttpResponse } from "@modelscript/std/http";

export function main(): i32 {
  let payload: HashMap<String, JsonValue> = {};
  payload.put("service", JsonValue.Str("modelscript"));
  payload.put("ok", JsonValue.Bool(true));
  payload.put("version", JsonValue.Number(1.0));

  let body = Json.stringify(JsonValue.Object(payload));
  let parsed = Json.parse(body) catch JsonValue.Null;

  let serviceName = "unknown";
  switch (parsed) {
    JsonValue.Object(obj) => {
      let entry = obj.get("service");
      if (entry != null) {
        switch (entry) {
          JsonValue.Str(s) => { serviceName = s; }
          _ => {}
        }
      }
    }
    _ => {
      eprintln("error: expected JSON object");
      return 1;
    }
  }

  let headers: Vector<HttpHeader> = [
    HttpHeader { name: "Content-Type", value: "application/json" },
  ];
  let resp = HttpResponse {
    statusCode: 200,
    reason: "OK",
    version: "HTTP/1.1",
    headers: headers,
    body: body,
  };

  println("parsed service=" + serviceName);
  println(formatHttpResponse(resp));
  return 0;
}
