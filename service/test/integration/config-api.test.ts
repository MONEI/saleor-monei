import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { TransactionCanceledException } from "@aws-sdk/client-dynamodb";
import { TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import nock from "nock";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createSecrets } from "../../src/crypto/secrets.ts";
import { createChannels } from "../../src/db/channels.ts";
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
const configs = createConfigs(table);
const channels = createChannels(table, configs);
const secrets = createSecrets(env);
const server = createNodeServer(env, table);
const channel = { id: "Q2hhbm5lbDox", name: "Europe", slug: "europe" };
const key = "pk" + "_test_config_fixture_1234";
const config = { name: "Europe payments", mode: "test", key, methods: ["card"], orderIdPrefix: "" };
const accountId = "account-from-monei";

type Tenant = { api: string; origin: string; appId: string; token: string; appToken: string };
let origin: string;
let tenantA: Tenant;
let tenantB: Tenant;
let limitedToken: string;

beforeAll(async () => {
  nock.disableNetConnect();
  nock.enableNetConnect(/^(?:127\.0\.0\.1|dynamodb-local):\d+$/);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No HTTP test server address");
  origin = `http://127.0.0.1:${address.port}`;
  tenantA = await register("a", "app-a");
  tenantB = await register("b", "app-b");
  limitedToken = await sign("app-a", ["HANDLE_PAYMENTS"], (await keyPair("a")).privateKey);
});

afterEach(() => {
  vi.restoreAllMocks();
  nock.cleanAll();
});
afterAll(async () => {
  nock.cleanAll();
  nock.enableNetConnect();
  if (server.listening) {
    const closed = once(server, "close");
    server.close();
    await closed;
  }
});

const tenantKeys = new Map<string, ReturnType<typeof generateKeyPair>>();
function keyPair(tenant: string) {
  let pair = tenantKeys.get(tenant);
  if (!pair) {
    pair = generateKeyPair("RS256");
    tenantKeys.set(tenant, pair);
  }
  return pair;
}

function sign(appId: string, userPermissions: string[], privateKey: CryptoKey) {
  return new SignJWT({ app: appId, user_permissions: userPermissions })
    .setProtectedHeader({ alg: "RS256" })
    .setExpirationTime("5m")
    .sign(privateKey);
}

async function register(name: string, appId: string, signer = name): Promise<Tenant> {
  const { publicKey, privateKey } = await keyPair(signer);
  const tenantOrigin = `https://${name}.saleor.example.test`;
  const api = `${tenantOrigin}/graphql/`;
  const appToken = `app-installation-${appId}`;
  const saleor = nock(tenantOrigin)
    .post("/graphql/")
    .reply(200, { data: { app: { id: appId, identifier: "com.monei.saleor" } } })
    .get("/.well-known/jwks.json")
    .reply(200, { keys: [await exportJWK(publicKey)] });
  const response = await fetch(`${origin}/api/register`, {
    method: "POST",
    headers: { "saleor-api-url": api, "content-type": "application/json" },
    body: JSON.stringify({ auth_token: appToken }),
  });
  expect(response.status).toBe(200);
  expect(saleor.isDone()).toBe(true);
  return {
    api,
    origin: tenantOrigin,
    appId,
    token: await sign(appId, ["MANAGE_APPS"], privateKey),
    appToken,
  };
}

function request(tenant: Tenant, method = "GET", path = "", body?: unknown, token = tenant.token) {
  return fetch(`${origin}/api/config/${path}`, {
    method,
    headers: {
      "authorization-bearer": token,
      "saleor-api-url": tenant.api,
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function mockChannels(tenant: Tenant) {
  return nock(tenant.origin, { reqheaders: { authorization: `Bearer ${tenant.appToken}` } })
    .post("/graphql/", { query: "query ConfigChannels { channels { id name slug } }" })
    .reply(200, { data: { channels: [channel] } });
}

function mockKey(livemode = false) {
  return nock("https://api.monei.com", { reqheaders: { authorization: key } })
    .get("/v1/allowed-payment-methods")
    .reply(200, { accountId, livemode, paymentMethods: ["card"] });
}

async function create(tenant: Tenant) {
  const provider = mockKey();
  const response = await request(tenant, "POST", "", config);
  expect(response.status).toBe(201);
  expect(provider.isDone()).toBe(true);
  return ((await response.json()) as { configId: string }).configId;
}

async function mappedConfig(tenant: Tenant) {
  const configId = await create(tenant);
  const saleor = mockChannels(tenant);
  expect(
    (await request(tenant, "PUT", "channels", { channelId: channel.id, configId })).status,
  ).toBe(204);
  expect(saleor.isDone()).toBe(true);
  return configId;
}

async function list(tenant: Tenant) {
  const saleor = mockChannels(tenant);
  const response = await request(tenant);
  expect(response.status).toBe(200);
  expect(saleor.isDone()).toBe(true);
  return (await response.json()) as { configs: { configId: string; credential: unknown }[] };
}

const id = randomUUID();
it("rejects a dashboard JWT signed by a replacement instance before registration", async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const replacement = nock(tenantA.origin)
    .get("/.well-known/jwks.json")
    .reply(200, { keys: [await exportJWK(publicKey)] });
  const token = await sign(tenantA.appId, ["MANAGE_APPS"], privateKey);

  expect((await request(tenantA, "GET", id, undefined, token)).status).toBe(401);
  expect(replacement.isDone()).toBe(false);
});

it.each([
  ["GET", "", undefined],
  ["POST", "", config],
  ["GET", id, undefined],
  ["PATCH", id, { name: "renamed" }],
  ["DELETE", id, undefined],
  ["PUT", "channels", { channelId: channel.id, configId: id }],
  ["POST", "reinstall", { action: "keep" }],
])("%s /api/config/%s requires a dashboard JWT with Manage apps", async (method, path, body) => {
  expect((await request(tenantA, method, path, body, "")).status).toBe(401);
  expect((await request(tenantA, method, path, body, limitedToken)).status).toBe(401);
});

it("blocks a reinstalled app until staff explicitly keeps its configurations", async () => {
  const original = await register("keep", "app-original");
  const configId = await mappedConfig(original);
  const reinstalled = await register("keep", "app-reinstalled");

  expect((await request(original, "GET", configId)).status).toBe(401);
  expect(await list(reinstalled)).toMatchObject({
    needsConfirmation: true,
    configs: [{ configId, name: "Europe payments" }],
    mappings: [{ channelId: "Q2hhbm5lbDox", configId }],
  });
  expect((await request(reinstalled, "PATCH", configId, { name: "renamed" })).status).toBe(409);
  expect((await request(reinstalled, "POST", "reinstall", { action: "keep" })).status).toBe(204);
  expect(await list(reinstalled)).toMatchObject({
    needsConfirmation: false,
    configs: [{ configId }],
    mappings: [{ channelId: "Q2hhbm5lbDox", configId }],
  });
});

it("clears channel mappings and keeps credentials for old payments when staff discards a reinstall", async () => {
  const original = await register("discard", "app-original");
  const configId = await mappedConfig(original);
  const reinstalled = await register("discard", "app-reinstalled");
  const installationId = getInstallationId(reinstalled.api);

  expect((await request(reinstalled, "POST", "reinstall", { action: "delete" })).status).toBe(204);
  expect(await list(reinstalled)).toMatchObject({
    needsConfirmation: false,
    configs: [],
    mappings: [],
  });
  expect(await channels.list(installationId)).toEqual([]);
  expect(await configs.get(installationId, configId)).toMatchObject({
    deletedAt: expect.any(Number),
    credentials: { test: { accountId } },
  });
});

function pauseNextWrite(type: typeof UpdateCommand | typeof TransactWriteCommand) {
  const arrived = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const client = table.getDocumentClient();
  const send = client.send.bind(client);
  let isNextWrite = true;
  vi.spyOn(client, "send").mockImplementation(async (command) => {
    if (isNextWrite && command instanceof type) {
      isNextWrite = false;
      arrived.resolve();
      await resume.promise;
    }
    return send(command);
  });
  return { arrived: arrived.promise, resume: resume.resolve };
}

it.each(["keep", "delete"])("refuses a stale dashboard reinstall decision to %s configurations", async (action) => {
  const name = `stale-reinstall-${action}`;
  const original = await register(name, "same-app", `${name}-original`);
  const configId = await mappedConfig(original);
  const oldRegistration = await register(name, "same-app", `${name}-old`);
  const paused = pauseNextWrite(UpdateCommand);
  const pending = request(oldRegistration, "POST", "reinstall", { action });
  try {
    await Promise.race([paused.arrived, pending.then(() => {
      throw new Error("The original reinstall did not reach its write");
    })]);
    const replacement = await register(name, "same-app", `${name}-replacement`);
    paused.resume();

    expect((await pending).status).toBe(409);
    expect(await list(replacement)).toMatchObject({
      needsConfirmation: true,
      discardingConfigs: false,
      configs: [{ configId }],
      mappings: [{ channelId: channel.id, configId }],
    });
  } finally {
    paused.resume();
    await pending;
  }
});

it("refuses a config write authenticated before a same-ID key change and confirmation", async () => {
  const original = await register("stale-write", "same-app");
  const configId = await create(original);
  const paused = pauseNextWrite(TransactWriteCommand);
  const pending = request(original, "PATCH", configId, { name: "stale update" });
  try {
    await Promise.race([paused.arrived, pending.then(() => {
      throw new Error("The original configuration did not reach its write");
    })]);
    const replacement = await register("stale-write", "same-app", "stale-write-replacement");
    expect((await request(replacement, "POST", "reinstall", { action: "keep" })).status).toBe(204);
    paused.resume();

    expect((await pending).status).toBe(409);
    expect((await configs.get(getInstallationId(replacement.api), configId))?.name).toBe(
      "Europe payments",
    );
  } finally {
    paused.resume();
    await pending;
  }
});

it("does not let installation B read or change installation A's configuration", async () => {
  const configId = await create(tenantA);
  expect((await request(tenantB, "GET", configId)).status).toBe(404);
  expect((await request(tenantB, "PATCH", configId, { name: "foreign override" })).status).toBe(
    404,
  );
});

it("refuses a test key when MONEI reports a live account", async () => {
  const provider = mockKey(true);
  expect((await request(tenantA, "POST", "", config)).status).toBe(400);
  expect(provider.isDone()).toBe(true);
});

it("stores the account ID returned by MONEI for later account-swap checks", async () => {
  const configId = await create(tenantA);
  const entry = await configs.get(getInstallationId(tenantA.api), configId);
  expect(entry?.credentials.test?.accountId).toBe("account-from-monei");
});

it("preserves the stored API key when the update changes only the enabled methods", async () => {
  const configId = await create(tenantA);
  expect((await request(tenantA, "PATCH", configId, { methods: ["paypal"] })).status).toBe(204);
  const entry = await configs.get(getInstallationId(tenantA.api), configId);
  expect(entry?.methods).toEqual(["paypal"]);
  expect(await secrets.decrypt(entry?.credentials.test?.key ?? "")).toBe(key);
});

it.each([
  {
    code: "TransactionConflict",
    status: 409,
    message: "The configuration changed. Reload and try again.",
    logged: [],
  },
  {
    code: "ValidationError",
    status: 500,
    message: "Could not complete the configuration request.",
    logged: ["config_request_failed"],
  },
])("handles a canceled config write with $code", async ({ code, status, message, logged }) => {
  const configId = await create(tenantA);
  const client = table.getDocumentClient();
  const send = client.send.bind(client);
  vi.spyOn(client, "send").mockImplementation((command) => {
    if (command instanceof TransactWriteCommand) {
      return Promise.reject(
        new TransactionCanceledException({
          $metadata: {},
          message: "Transaction canceled",
          CancellationReasons: [{ Code: code }],
        }),
      );
    }
    return send(command);
  });
  const logs = vi.spyOn(console, "error").mockImplementation(() => {});

  const response = await request(tenantA, "PATCH", configId, { name: "renamed" });

  expect(response.status).toBe(status);
  expect(await response.json()).toEqual({ error: message });
  expect(logs.mock.calls.map(([entry]) => JSON.parse(entry).event)).toEqual(logged);
});

it("tells the page to hide Connect on a host that the default broker refuses", async () => {
  expect(await list(tenantB)).toMatchObject({ canConnect: false });
});

it("keeps the full key and ciphertext out of the configuration list", async () => {
  const configId = await create(tenantB);
  const { configs: listed } = await list(tenantB);
  const entry = listed.find((item: { configId: string }) => item.configId === configId);
  expect(entry?.credential).toEqual({
    type: "manual",
    mode: "test",
    accountId: "account-from-monei",
    keyLast4: "1234",
  });
  const stored = await configs.get(getInstallationId(tenantB.api), configId);
  expect(JSON.stringify(entry)).not.toContain(stored?.credentials.test?.key);
  expect(JSON.stringify(entry)).not.toContain(key);
});

it("deletes only the selected configuration's mapping when an active configuration is removed", async () => {
  const configId = await mappedConfig(tenantB);
  const otherId = await create(tenantB);
  const installationId = getInstallationId(tenantB.api);
  await channels.set(installationId, "Q2hhbm5lbDoy", otherId);

  expect((await request(tenantB, "DELETE", configId)).status).toBe(204);
  expect(await channels.list(installationId)).toEqual([
    { channelId: "Q2hhbm5lbDoy", configId: otherId },
  ]);
  expect((await request(tenantB, "GET", configId)).status).toBe(404);
});
