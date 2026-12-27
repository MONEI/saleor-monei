import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { afterEach, expect, it, vi } from "vitest";
import { env } from "../integration/webhookServer.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each([
  ["a header", { headers: { "saleor-api-url": "https://\u4e2d.example.test/graphql/" } }],
  ["a cookie", { headers: {}, cookies: ["session=\u4e2d"] }],
])("refuses %s with characters above U+00FF without a critical log", async (_name, input) => {
  vi.stubEnv("STAGE", env.STAGE);
  vi.stubEnv("PUBLIC_BASE_URL", env.PUBLIC_BASE_URL);
  vi.stubEnv("AWS_REGION", env.AWS_REGION);
  vi.stubEnv("ENCRYPTION_KEY", env.ENCRYPTION_KEY);
  const { handler } = await import("../../src/entries/lambda.ts");
  const logs = vi.spyOn(console, "error").mockImplementation(() => {});
  const event = {
    rawPath: "/api/webhooks/transaction-initialize-session",
    rawQueryString: "",
    body: "{}",
    isBase64Encoded: false,
    requestContext: { http: { method: "POST" } },
    ...input,
  } as unknown as APIGatewayProxyEventV2;

  await expect(handler(event)).resolves.toEqual({ statusCode: 400, body: "Bad request" });
  expect(logs).toHaveBeenCalledExactlyOnceWith('{"level":"warning","event":"request_malformed"}');
});
