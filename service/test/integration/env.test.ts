import { describe, expect, it } from "vitest";
import { canUseConnect, readEnv } from "../../src/env.ts";

describe("production startup", () => {
  it.each([
    { key: "ENCRYPTION_KEY", value: "a".repeat(43), bug: "use an env-supplied data key" },
    { key: "ALLOW_HTTP", value: "true", bug: "accept plain-HTTP Saleor and return URLs" },
    { key: "LOCAL_SALEOR_API_URL", value: "http://127.0.0.1/graphql/", bug: "allow a private Saleor endpoint" },
  ])("refuses $key so production cannot $bug", ({ key, value }) => {
    expect(() =>
      readEnv({
        STAGE: "prod",
        AWS_REGION: "eu-west-1",
        PUBLIC_BASE_URL: "https://app.example.test",
        [key]: value,
      }),
    ).toThrow(
      expect.objectContaining({
        issues: [{ code: "custom", path: [key], message: "Only allowed with STAGE=local" }],
      }),
    );
  });
});

it.each([
  { baseUrl: "https://saleor.monei.com", connectUrl: undefined, isOffered: true },
  { baseUrl: "https://pay.example.test", connectUrl: undefined, isOffered: false },
  { baseUrl: "https://pay.example.test", connectUrl: "https://broker.example.test", isOffered: true },
])(
  "offers Connect only where the broker accepts the app: $baseUrl with broker $connectUrl",
  ({ baseUrl, connectUrl, isOffered }) => {
    const env = readEnv({
      STAGE: "prod",
      AWS_REGION: "eu-west-1",
      PUBLIC_BASE_URL: baseUrl,
      MONEI_CONNECT_URL: connectUrl,
    });
    expect(canUseConnect(env)).toBe(isOffered);
  },
);
