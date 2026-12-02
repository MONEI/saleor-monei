import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import nock from "nock";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { createSecrets } from "../../src/crypto/secrets.ts";
import { createConfigs } from "../../src/db/configs.ts";
import { getInstallationId } from "../../src/db/installations.ts";
import { createNodeServer } from "../../src/entries/http.ts";
import { readEnv } from "../../src/env.ts";
import { useLocalTable } from "./localTable.ts";

const table = useLocalTable();
const env = readEnv({
  STAGE: "local",
  PUBLIC_BASE_URL: "https://app.example.test",
  AWS_REGION: "eu-west-1",
  ENCRYPTION_KEY: "a".repeat(43),
});
const server = createNodeServer(env, table);
const saleor = "https://saleor.example.test";
const saleorApiUrl = `${saleor}/graphql/`;
const appId = "app-apple-pay";
const configId = randomUUID();
const key = "pk" + "_live_domain_fixture";
const domainName = "shop.example.test";
let origin: string;
let token: string;
let limitedToken: string;

beforeAll(async () => {
  nock.disableNetConnect();
  nock.enableNetConnect(/^(?:127\.0\.0\.1|dynamodb-local):\d+$/);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No HTTP test server address");
  origin = `http://127.0.0.1:${address.port}`;

  const { publicKey, privateKey } = await generateKeyPair("RS256");
  nock(saleor)
    .post("/graphql/")
    .reply(200, { data: { app: { id: appId, identifier: "com.monei.saleor" } } })
    .get("/.well-known/jwks.json")
    .reply(200, { keys: [await exportJWK(publicKey)] });
  const registered = await fetch(`${origin}/api/register`, {
    method: "POST",
    headers: { "saleor-api-url": saleorApiUrl, "content-type": "application/json" },
    body: JSON.stringify({ auth_token: "saleor-installation-fixture" }),
  });
  expect(registered.status).toBe(200);

  const secrets = createSecrets(env);
  await createConfigs(table).create(getInstallationId(saleorApiUrl), configId, {
    name: "Storefront",
    mode: "live",
    credentials: {
      live: { accountId: "live-account", key: await secrets.encrypt(key) },
      test: { accountId: "test-account", key: await secrets.encrypt("pk" + "_test_domain_fixture") },
    },
    methods: ["applePay"],
    orderIdPrefix: "",
  });

  function sign(permission: string) {
    return new SignJWT({ app: appId, user_permissions: [permission] })
      .setProtectedHeader({ alg: "RS256" })
      .setExpirationTime("5m")
      .sign(privateKey);
  }
  [token, limitedToken] = await Promise.all([sign("MANAGE_APPS"), sign("HANDLE_PAYMENTS")]);
});

afterEach(() => nock.cleanAll());
afterAll(async () => {
  nock.enableNetConnect();
  if (!server.listening) return;
  const closed = once(server, "close");
  server.close();
  await closed;
});

function registerDomain(host: string, jwt: string | null = token) {
  return fetch(`${origin}/api/config/${configId}/apple-pay-domain`, {
    method: "POST",
    headers: {
      "saleor-api-url": saleorApiUrl,
      "content-type": "application/json",
      ...(jwt && { "authorization-bearer": jwt }),
    },
    body: JSON.stringify({ domainName: host }),
  });
}

it("requires a dashboard JWT with Manage apps before registering a domain", async () => {
  expect((await registerDomain(domainName, null)).status).toBe(401);
  expect((await registerDomain(domainName, limitedToken)).status).toBe(401);
});

it.each(["shop.example.test/checkout", "https://shop.example.test"])(
  "rejects %s before calling MONEI",
  async (host) => {
    const monei = nock("https://api.monei.com")
      .post("/v1/apple-pay/domains")
      .reply(200, { success: true });
    expect((await registerDomain(host)).status).toBe(400);
    expect(monei.isDone()).toBe(false);
  },
);

it("registers the hostname with the config's active key", async () => {
  const monei = nock("https://api.monei.com", { reqheaders: { authorization: key } })
    .post("/v1/apple-pay/domains", { domainName: "shop.example.test" })
    .reply(200, { success: true });
  const response = await registerDomain(domainName);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ success: true, domainName: "shop.example.test" });
  expect(monei.isDone()).toBe(true);
});

it("returns MONEI's verification error to the merchant", async () => {
  const monei = nock("https://api.monei.com")
    .post("/v1/apple-pay/domains")
    .reply(400, {
      status: "ERROR",
      statusCode: 400,
      message: "Domain association file not found.",
    });
  const response = await registerDomain(domainName);
  expect(response.status).toBe(502);
  expect(await response.json()).toEqual({ error: "Domain association file not found." });
  expect(monei.isDone()).toBe(true);
});
