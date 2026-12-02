import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import { DeleteTableCommand } from "@aws-sdk/client-dynamodb";
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { exportJWK, generateKeyPair } from "jose";
import nock from "nock";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { createInstallations, getInstallationId } from "../../src/db/installations.ts";
import { createTable, ensureLocalTable } from "../../src/db/table.ts";
import { createNodeServer } from "../../src/entries/http.ts";
import { readEnv } from "../../src/env.ts";
import { createSaleorApp } from "../../src/saleor/app.ts";

const saleorOrigin = "https://saleor.example.test";
const saleorApiUrl = `${saleorOrigin}/graphql/`;
const getInstallationKey = { PK: "INSTALLATION#5CBAE8nBTPUet57WsxOhiG", SK: "INSTALLATION" };
const env = readEnv({
  STAGE: "local",
  PUBLIC_BASE_URL: "https://app.example.test",
  AWS_REGION: "eu-west-1",
  DYNAMODB_ENDPOINT: process.env.DYNAMODB_ENDPOINT,
  ENCRYPTION_KEY: "a".repeat(43),
});

const tableName = `saleor-monei-test-${randomUUID()}`;
const table = createTable(env, tableName);
const client = table.getDocumentClient();
let server: Server;
let registerUrl: string;

beforeAll(async () => {
  if (!env.DYNAMODB_ENDPOINT)
    throw new Error("DYNAMODB_ENDPOINT is required for integration tests");
  await ensureLocalTable(table);

  nock.disableNetConnect();
  nock.enableNetConnect(/^(?:127\.0\.0\.1|localhost|dynamodb-local):\d+$/);

  server = createNodeServer(env, table).listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No HTTP test server address");
  registerUrl = `http://127.0.0.1:${address.port}/api/register`;
});

afterEach(() => nock.cleanAll());

afterAll(async () => {
  nock.cleanAll();
  nock.enableNetConnect();
  if (server) {
    const closed = once(server, "close");
    server.close();
    await closed;
    await client.send(new DeleteTableCommand({ TableName: tableName }));
  }
  client.destroy();
});

function register(apiUrl: string) {
  return fetch(registerUrl, {
    method: "POST",
    headers: { "saleor-api-url": apiUrl, "content-type": "application/json" },
    body: JSON.stringify({ auth_token: "saleor-installation-fixture" }),
  });
}

it.each([
  "10.0.0.1",
  "172.16.0.1",
  "192.168.0.1",
  "127.0.0.1",
  "169.254.169.254",
  "[::1]",
  "[fd00::1]",
  "[fe80::1]",
  "[::ffff:127.0.0.1]",
  "2130706433",
  "0x7f000001",
])("refuses Saleor registration for the non-public address %s", async (host) => {
  const response = await register(`https://${host}/graphql/`);
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ error: { code: "SALEOR_URL_PROHIBITED" } });
});

it("refuses plain-HTTP Saleor registration unless ALLOW_HTTP is set", async () => {
  const response = await register("http://saleor.example.test/graphql/");
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ error: { code: "SALEOR_URL_PROHIBITED" } });
});

async function generateJwks() {
  const { publicKey } = await generateKeyPair("RS256");
  return { keys: [await exportJWK(publicKey)] };
}

async function mockRegistrations(
  appIds: string[],
  jwksByRegistration?: object[],
  path = "/graphql/",
) {
  const jwks = jwksByRegistration ?? [await generateJwks()];
  for (const [index, id] of appIds.entries()) {
    nock(saleorOrigin)
      .post(path)
      .reply(200, { data: { app: { id, identifier: "com.monei.saleor" } } })
      .get("/.well-known/jwks.json")
      .reply(200, jwks[index] ?? jwks[0]);
  }
}

it("rejects redirects during app identity verification", async () => {
  nock(saleorOrigin).post("/redirect/graphql/").reply(307, "", {
    location: "http://alternate.example.test/graphql/",
  });
  const alternate = nock("http://alternate.example.test")
    .post("/graphql/")
    .reply(200, { data: { app: { id: "another-app", identifier: "com.monei.saleor" } } });

  const response = await register(`${saleorOrigin}/redirect/graphql/`);
  expect(response.status).toBe(401);
  expect(await response.json()).toMatchObject({ error: { code: "UNKNOWN_APP_ID" } });
  expect(alternate.isDone()).toBe(false);
});

it("rejects redirects while fetching the registration JWKS", async () => {
  const redirected = nock(saleorOrigin)
    .post("/jwks-redirect/graphql/")
    .reply(200, { data: { app: { id: "app-with-redirect", identifier: "com.monei.saleor" } } })
    .get("/.well-known/jwks.json")
    .reply(302, "", { location: "/replacement-jwks" });
  const replacement = nock(saleorOrigin)
    .get("/replacement-jwks")
    .reply(200, await generateJwks());

  const response = await register(`${saleorOrigin}/jwks-redirect/graphql/`);
  expect(response.status).toBe(401);
  expect(await response.json()).toMatchObject({ error: { code: "JWKS_NOT_AVAILABLE" } });
  expect(redirected.isDone()).toBe(true);
  expect(replacement.isDone()).toBe(false);
});

it("keeps earlier orders reachable by preserving the installation ID across an app reinstall", async () => {
  await mockRegistrations(["app-first", "app-second"]);

  const installation = () =>
    client.send(
      new GetCommand({ TableName: tableName, Key: getInstallationKey, ConsistentRead: true }),
    );

  expect((await register(saleorApiUrl)).status).toBe(200);
  expect((await installation()).Item).toMatchObject({
    appId: "app-first",
    saleorApiUrl,
    needsConfirmation: false,
  });

  expect((await register(saleorApiUrl)).status).toBe(200);
  expect((await installation()).Item).toMatchObject({
    appId: "app-second",
    saleorApiUrl,
    needsConfirmation: true,
  });
  expect((await createSaleorApp(table).apl.get(saleorApiUrl))?.appId).toBe("app-second");
});

it("rejects a second registration before it can verify a token against Saleor", async () => {
  const path = "/overlapping/graphql/";
  const url = `${saleorOrigin}${path}`;
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<object>();
  nock(saleorOrigin)
    .post(path)
    .reply(200, () => {
      entered.resolve();
      return resume.promise;
    })
    .get("/.well-known/jwks.json")
    .reply(200, await generateJwks());
  const overlapping = nock(saleorOrigin)
    .post(path)
    .reply(200, { data: { app: { id: "app-overlapping", identifier: "com.monei.saleor" } } });

  const first = register(url);
  try {
    await Promise.race([
      entered.promise,
      first.then(() => {
        throw new Error("First registration did not reach Saleor");
      }),
    ]);
    const second = await register(url);
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ error: { code: "REGISTRATION_IN_PROGRESS" } });
    expect(overlapping.isDone()).toBe(false);
  } finally {
    resume.resolve({ data: { app: { id: "app-in-progress", identifier: "com.monei.saleor" } } });
    await first;
  }
  expect((await first).status).toBe(200);
  expect((await createSaleorApp(table).apl.get(url))?.appId).toBe("app-in-progress");
});

it("requires confirmation when the registered keys change with the same app ID", async () => {
  const sameAppId = "app-with-reused-id";
  const path = "/another/graphql/";
  const url = `${saleorOrigin}${path}`;
  await mockRegistrations(
    [sameAppId, sameAppId],
    [await generateJwks(), await generateJwks()],
    path,
  );
  const get = () => createInstallations(table).get(getInstallationId(url));

  expect((await register(url)).status).toBe(200);
  expect(await get()).toMatchObject({ appId: sameAppId, needsConfirmation: false });
  expect((await register(url)).status).toBe(200);
  expect(await get()).toMatchObject({ appId: sameAppId, needsConfirmation: true });
});
