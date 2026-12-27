import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { createTable } from "../db/table.ts";
import { readEnv } from "../env.ts";
import { log, logUnhandledRequest } from "../log.ts";
import { createHandler } from "./router.ts";

const env = readEnv();
const handle = createHandler(env, createTable(env));
const origin = new URL(env.PUBLIC_BASE_URL).origin;

function readRequest(event: APIGatewayProxyEventV2): Request | undefined {
  const { method } = event.requestContext.http;
  const query = event.rawQueryString ? `?${event.rawQueryString}` : "";
  const body =
    event.isBase64Encoded && event.body !== undefined
      ? Buffer.from(event.body, "base64")
      : event.body;
  try {
    const headers = new Headers();
    for (const [name, value] of Object.entries(event.headers)) {
      if (value !== undefined) {
        headers.set(name, value);
      }
    }
    if (event.cookies?.length) {
      headers.set("cookie", event.cookies.join("; "));
    }
    return new Request(`${origin}${event.rawPath}${query}`, { method, headers, body });
  } catch (error) {
    // API Gateway decodes headers as UTF-8, and Headers refuses characters above U+00FF.
    if (error instanceof TypeError) return;
    throw error;
  }
}

export async function handler(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyStructuredResultV2> {
  try {
    const request = readRequest(event);
    if (!request) {
      log("warning", "request_malformed", {});
      return { statusCode: 400, body: "Bad request" };
    }
    const response = await handle(request);
    const responseHeaders = Object.fromEntries(response.headers);
    delete responseHeaders["set-cookie"];

    return {
      statusCode: response.status,
      headers: responseHeaders,
      cookies: response.headers.getSetCookie(),
      body: await response.text(),
    };
  } catch (error) {
    logUnhandledRequest(event.rawPath, error);
    return { statusCode: 500, body: "Internal server error" };
  }
}
