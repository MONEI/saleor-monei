import { randomUUID } from "node:crypto";
import { DeleteCommand } from "@aws-sdk/lib-dynamodb";
import type { APIGatewayProxyEventV2 } from "aws-lambda";
import nock from "nock";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createSecrets } from "../../src/crypto/secrets.ts";
import { createConfigs } from "../../src/db/configs.ts";
import { createTable, ensureLocalTable } from "../../src/db/table.ts";
import { callbackKey, manualSignature, rawCallback } from "../support/moneiCallback.ts";
import { env } from "./webhookServer.ts";

const localEnv = { ...env, DYNAMODB_ENDPOINT: process.env.DYNAMODB_ENDPOINT };
const table = createTable(localEnv);
const configs = createConfigs(table);
const installationId = `lambda-${randomUUID()}`;
const configId = "fixture-config";

beforeAll(async () => {
  if (!localEnv.DYNAMODB_ENDPOINT)
    throw new Error("DYNAMODB_ENDPOINT is required for integration tests");
  await ensureLocalTable(table);
});

afterAll(async () => {
  const client = table.getDocumentClient();
  try {
    if (!localEnv.DYNAMODB_ENDPOINT) return;
    const entry = await configs.get(installationId, configId);
    if (entry) {
      await client.send(new DeleteCommand({
        TableName: table.getName(),
        Key: { PK: entry.PK, SK: entry.SK },
      }));
    }
  } finally {
    client.destroy();
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  nock.cleanAll();
  nock.enableNetConnect();
});

it("preserves the signature of a base64-encoded API Gateway v2 callback body", async () => {
  const accountId = "fixture-account";
  await configs.create(installationId, configId, {
    name: "Payments",
    mode: "test",
    credentials: { test: { accountId, key: await createSecrets(env).encrypt(callbackKey) } },
    methods: ["card"],
    orderIdPrefix: "",
  });

  vi.stubEnv("STAGE", env.STAGE);
  vi.stubEnv("PUBLIC_BASE_URL", env.PUBLIC_BASE_URL);
  vi.stubEnv("AWS_REGION", env.AWS_REGION);
  vi.stubEnv("ENCRYPTION_KEY", env.ENCRYPTION_KEY);
  const { handler } = await import("../../src/entries/lambda.ts");

  nock.disableNetConnect();
  nock.enableNetConnect(/^(?:127\.0\.0\.1|localhost|dynamodb-local):\d+$/);
  const fetch = nock("https://api.monei.com", { reqheaders: { authorization: callbackKey } })
    .get("/v1/payments/fixture-payment")
    .reply(200, {
      id: "fixture-payment",
      status: "SUCCEEDED",
      amount: 1800,
      currency: "EUR",
      accountId,
      livemode: false,
      metadata: { installationId, configId, saleorTransactionId: "missing-intent" },
    });
  const logs = vi.spyOn(console, "error").mockImplementation(() => {});
  const path = `/api/callbacks/monei/${installationId}/${configId}`;
  const event: APIGatewayProxyEventV2 = {
    version: "2.0",
    routeKey: "$default",
    rawPath: path,
    rawQueryString: "",
    headers: { "monei-signature": manualSignature },
    body: Buffer.from(rawCallback, "utf8").toString("base64"),
    isBase64Encoded: true,
    requestContext: {
      accountId: "fixture",
      apiId: "fixture",
      domainName: "app.example.test",
      domainPrefix: "app",
      requestId: "fixture",
      routeKey: "$default",
      stage: "$default",
      time: "01/Jan/2026:00:00:00 +0000",
      timeEpoch: 1767225600000,
      http: {
        method: "POST",
        path,
        protocol: "HTTP/1.1",
        sourceIp: "127.0.0.1",
        userAgent: "test",
      },
    },
  };
  await expect(handler(event)).resolves.toMatchObject({ statusCode: 204 });
  expect(fetch.isDone()).toBe(true);
  expect(logs).toHaveBeenCalledWith(
    expect.stringMatching(/"event":"callback_intent_missing","signature":"verified"/),
  );
});
