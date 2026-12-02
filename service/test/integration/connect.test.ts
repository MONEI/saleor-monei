import { createHash, createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import nock from "nock";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createSecrets } from "../../src/crypto/secrets.ts";
import { createConfigs, type Mode } from "../../src/db/configs.ts";
import { createInstallations, getInstallationId } from "../../src/db/installations.ts";
import { createNodeServer } from "../../src/entries/http.ts";
import { readEnv } from "../../src/env.ts";
import { useLocalTable } from "./localTable.ts";

const table = useLocalTable();
const env = readEnv({
  STAGE: "local",
  PUBLIC_BASE_URL: "https://app.example.test",
  MONEI_CONNECT_URL: "https://broker.example.test",
  AWS_REGION: "eu-west-1",
  ENCRYPTION_KEY: "a".repeat(43),
});
const server = createNodeServer(env, table);
const configs = createConfigs(table);
const secrets = createSecrets(env);
const api = "https://api.monei.com";
const redirectUri = "https://app.example.test/api/connect/callback";
const code = "broker-authorization-code";
const testCredentials = {
  apiKey: "mk" + "_fixture_test_1234",
  signingSecret: "mk" + "sec_fixture_test",
  accountId: "test-account",
};
const liveCredentials = {
  apiKey: "mk" + "_fixture_live_5678",
  signingSecret: "mk" + "sec_fixture_live",
  accountId: "live-account",
};
const manualKey = "pk" + "_fixture_manual";
const draft = { name: "Payments", mode: "test", methods: ["card"], orderIdPrefix: "" } as const;
type Session = { apiUrl: string; installationId: string; token: string; limitedToken: string };
let origin: string;
let shop: Session;
let otherShop: Session;

beforeAll(async () => {
  nock.disableNetConnect();
  nock.enableNetConnect(/^(?:127\.0\.0\.1|localhost|dynamodb-local):\d+$/);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No HTTP test server address");
  origin = `http://127.0.0.1:${address.port}`;
  [shop, otherShop] = await Promise.all([register("a"), register("b")]);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  nock.cleanAll();
});

afterAll(async () => {
  nock.enableNetConnect();
  if (!server.listening) return;
  const closed = once(server, "close");
  server.close();
  await closed;
});

async function register(name: string): Promise<Session> {
  const saleor = `https://${name}.saleor.example.test`;
  const apiUrl = `${saleor}/graphql/`;
  const appId = `app-${name}`;
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  nock(saleor)
    .post("/graphql/")
    .reply(200, { data: { app: { id: appId, identifier: "com.monei.saleor" } } })
    .get("/.well-known/jwks.json")
    .reply(200, { keys: [await exportJWK(publicKey)] });
  const response = await fetch(`${origin}/api/register`, {
    method: "POST",
    headers: { "saleor-api-url": apiUrl, "content-type": "application/json" },
    body: JSON.stringify({ auth_token: "fixture-installation-token" }),
  });
  expect(response.status).toBe(200);
  function sign(permission: string) {
    return new SignJWT({ app: appId, user_permissions: [permission] })
      .setProtectedHeader({ alg: "RS256" })
      .setExpirationTime("30m")
      .sign(privateKey);
  }
  return {
    apiUrl,
    installationId: getInstallationId(apiUrl),
    token: await sign("MANAGE_APPS"),
    limitedToken: await sign("HANDLE_PAYMENTS"),
  };
}

function dashboard(path: string, session: Session, body?: unknown, token = session.token) {
  return fetch(`${origin}/api/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      "saleor-api-url": session.apiUrl,
      "authorization-bearer": token,
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function seedManualConfig(mode: Mode = "test", session = shop) {
  const configId = randomUUID();
  const credential = { accountId: "manual-account", key: await secrets.encrypt(manualKey) };
  await configs.create(session.installationId, configId, {
    ...draft,
    mode,
    methods: ["card"],
    credentials: { [mode]: credential },
  });
  return { configId, credential };
}

async function start(
  input: { configId: string } | { config: typeof draft } = { config: draft },
  session = shop,
) {
  const response = await dashboard("connect/start", session, input);
  expect(response.status).toBe(200);
  const result = (await response.json()) as { url: string; configId: string; attemptId: string };
  const begin = new URL(result.url, origin);
  expect(begin.pathname).toBe("/api/connect/begin");
  const state = begin.searchParams.get("state");
  if (!state) throw new Error("No Connect state in begin URL");
  return { ...result, begin, state };
}

async function begin(started: Awaited<ReturnType<typeof start>>, session = shop) {
  const response = await dashboard("connect/begin", session, { state: started.state });
  expect(response.status).toBe(200);
  const setCookie = response.headers.getSetCookie()[0];
  const { url } = (await response.json()) as { url: string };
  return { ...started, brokerUrl: new URL(url), setCookie, cookie: setCookie.split(";")[0] };
}

function callback(state: string, cookie?: string) {
  const query = new URLSearchParams({ state, code });
  return fetch(`${origin}/api/connect/callback?${query}`, {
    headers: cookie ? { cookie } : undefined,
  });
}

function exchange(offer: object, brokerUrl?: URL) {
  return nock("https://broker.example.test")
    .post("/integrations/token", (body) => {
      if (brokerUrl) {
        const form = Object.fromEntries(new URLSearchParams(body));
        expect(form).toMatchObject({ client_id: "saleor", redirect_uri: redirectUri, code });
        const challenge = createHash("sha256").update(form.code_verifier).digest("base64url");
        expect(challenge).toBe(brokerUrl.searchParams.get("code_challenge"));
      }
      return true;
    })
    .reply(200, offer);
}

function probe(credentials: typeof testCredentials, mode: Mode, status = 200) {
  return nock(api, { reqheaders: { authorization: credentials.apiKey } })
    .get("/v1/allowed-payment-methods")
    .reply(status, { accountId: credentials.accountId, livemode: mode === "live" });
}

it("keeps the begin state and PKCE challenge linked to the exchange and saves both verified modes", async () => {
  const started = await start();
  const page = await fetch(started.begin);
  expect(page.status).toBe(200);
  expect(await page.text()).toContain("monei-connect:request-token");
  const attempt = await begin(started);
  expect(attempt.setCookie).toMatch(
    /^__Host-.*; Path=\/; Max-Age=900; HttpOnly; Secure; SameSite=Lax$/,
  );
  expect(attempt.brokerUrl.origin).toBe("https://broker.example.test");
  expect(attempt.brokerUrl.pathname).toBe("/integrations/authorize");
  expect(attempt.brokerUrl.searchParams.get("client_id")).toBe("saleor");
  expect(attempt.brokerUrl.searchParams.get("redirect_uri")).toBe(redirectUri);
  expect(attempt.brokerUrl.searchParams.get("state")).toBe(attempt.state);
  expect(await configs.get(shop.installationId, attempt.configId)).toBeUndefined();
  const broker = exchange({ test: testCredentials, live: liveCredentials }, attempt.brokerUrl);
  const test = probe(testCredentials, "test");
  const live = probe(liveCredentials, "live");

  const state = attempt.brokerUrl.searchParams.get("state")!;
  const response = await callback(state, attempt.cookie);
  expect(response.status).toBe(200);
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  for (const mock of [broker, test, live]) expect(mock.isDone()).toBe(true);

  const stored = await configs.get(shop.installationId, attempt.configId);
  expect(stored).toMatchObject({ name: "Payments", mode: "test" });
  for (const [mode, expected] of [
    ["test", testCredentials],
    ["live", liveCredentials],
  ] as const) {
    const credential = stored?.credentials[mode];
    expect(credential).toMatchObject({
      accountId: expected.accountId,
      key: /^v1\./,
      secret: /^v1\./,
    });
    expect(await secrets.decrypt(credential!.key)).toBe(expected.apiKey);
    expect(await secrets.decrypt(credential!.secret!)).toBe(expected.signingSecret);
  }
  const displayed = await dashboard(`config/${attempt.configId}`, shop);
  expect(await displayed.json()).toMatchObject({
    connectAttemptId: attempt.attemptId,
    credential: { type: "connect", mode: "test", accountId: "test-account", keyLast4: "1234" },
  });
});

it("saves test credentials and reports the live refusal when MONEI has not approved the account", async () => {
  const attempt = await begin(await start());
  exchange({ test: testCredentials, errors: { live: "not_approved" } });
  probe(testCredentials, "test");

  const response = await callback(attempt.state, attempt.cookie);
  expect(response.status).toBe(200);
  const html = await response.text();
  expect(html).toContain("<h1>MONEI is connected</h1>");
  expect(html).toContain("<span>Test connected.</span>");
  expect(html).toContain("<span>Live: Live keys are available after MONEI approves your account.</span>");
  expect((await configs.get(shop.installationId, attempt.configId))?.credentials).toEqual({
    test: { accountId: "test-account", key: expect.any(String), secret: expect.any(String) },
  });
  const displayed = await dashboard(`config/${attempt.configId}`, shop);
  expect(displayed.status).toBe(200);
  expect(await displayed.json()).toMatchObject({
    connectAttemptId: attempt.attemptId,
    connectSummary: "Test connected. Live: Live keys are available after MONEI approves your account.",
    credential: { type: "connect", mode: "test", accountId: "test-account", keyLast4: "1234" },
  });
});

it("reports both mode refusals and saves nothing when the broker issues no credentials", async () => {
  const attempt = await begin(await start());
  exchange({ errors: { test: "no_test_account", live: "not_approved" } });

  const response = await callback(attempt.state, attempt.cookie);
  expect(response.status).toBe(502);
  const html = await response.text();
  expect(html).toContain("<h1>MONEI could not complete this connection</h1>");
  expect(html).toContain("<span>Test: This MONEI account has no test account.</span>");
  expect(html).toContain("<span>Live: Live keys are available after MONEI approves your account.</span>");
  expect(await configs.get(shop.installationId, attempt.configId)).toBeUndefined();
});

it("reports a generic problem for an unknown broker code", async () => {
  const attempt = await begin(await start());
  exchange({ test: testCredentials, errors: { live: "future_refusal" } });
  probe(testCredentials, "test");

  const response = await callback(attempt.state, attempt.cookie);
  expect(response.status).toBe(200);
  const html = await response.text();
  expect(html).toContain("<span>Live: MONEI could not complete the connection. Start Connect again.</span>");
  expect(html).not.toContain("future_refusal");
});

it("exchanges the code only once when two callbacks arrive concurrently", async () => {
  const attempt = await begin(await start());
  const broker = exchange({ test: testCredentials });
  const provider = probe(testCredentials, "test");
  const responses = await Promise.all([
    callback(attempt.state, attempt.cookie),
    callback(attempt.state, attempt.cookie),
  ]);
  expect(responses.map(({ status }) => status).sort()).toEqual([200, 403]);
  expect(broker.isDone() && provider.isDone()).toBe(true);
});

it("refuses an expired state even if DynamoDB still has its row", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const attempt = await begin(await start());
  const broker = exchange({ test: testCredentials });
  vi.setSystemTime(new Date(Date.now() + 901_000));

  expect((await callback(attempt.state, attempt.cookie)).status).toBe(403);
  expect(broker.isDone()).toBe(false);
});

it("rejects begin under another installation's valid dashboard JWT", async () => {
  const attempt = await start();
  const response = await dashboard("connect/begin", otherShop, { state: attempt.state });
  expect(response.status).toBe(403);
  expect(response.headers.getSetCookie()).toEqual([]);
  await begin(attempt);
});

it("requires MANAGE_APPS on start before it issues a Connect state", async () => {
  for (const token of ["", shop.limitedToken]) {
    const response = await dashboard("connect/start", shop, { config: draft }, token);
    expect(response.status).toBe(401);
  }
});

it("requires MANAGE_APPS on begin before it gives the browser a nonce", async () => {
  const attempt = await start();
  for (const token of ["", shop.limitedToken]) {
    const response = await dashboard("connect/begin", shop, { state: attempt.state }, token);
    expect(response.status).toBe(401);
    expect(response.headers.getSetCookie()).toEqual([]);
  }
});

it("requires the cookie for the same attempt and leaves the state usable by the initiating browser", async () => {
  const attempt = await begin(await start());
  const other = await begin(await start());
  const otherNonce = other.cookie.slice(other.cookie.indexOf("=") + 1);
  const wrongCookie = attempt.cookie.replace(/=.*/, `=${otherNonce}`);
  const broker = exchange({ test: testCredentials });
  probe(testCredentials, "test");
  expect((await callback(attempt.state)).status).toBe(403);
  expect((await callback(attempt.state, wrongCookie)).status).toBe(403);
  expect(broker.isDone()).toBe(false);
  expect((await callback(attempt.state, attempt.cookie)).status).toBe(200);
});

it("keeps the live key when its probe fails and saves the verified test credentials", async () => {
  const { configId, credential } = await seedManualConfig("live");
  const attempt = await begin(await start({ configId }));
  exchange({ test: testCredentials, live: liveCredentials });
  const test = probe(testCredentials, "test");
  const live = probe(liveCredentials, "live", 401);

  const response = await callback(attempt.state, attempt.cookie);
  expect(response.status).toBe(200);
  expect(await response.text()).toContain("could not verify the credentials for live mode");
  expect(test.isDone() && live.isDone()).toBe(true);
  const stored = await configs.get(shop.installationId, configId);
  expect(stored?.credentials).toEqual({
    test: { accountId: "test-account", key: expect.any(String), secret: expect.any(String) },
    live: credential,
  });
});

it("keeps the old credentials when the live offer probes as test mode", async () => {
  const { configId, credential } = await seedManualConfig("live");
  const attempt = await begin(await start({ configId }));
  exchange({ live: liveCredentials });
  const live = probe(liveCredentials, "test");

  const response = await callback(attempt.state, attempt.cookie);
  expect(response.status).toBe(502);
  expect(live.isDone()).toBe(true);
  expect((await configs.get(shop.installationId, configId))?.credentials).toEqual({
    live: credential,
  });
});

it("preserves the live mode and its key when the broker only returns test credentials", async () => {
  const { configId, credential } = await seedManualConfig("live");
  const attempt = await begin(await start({ configId }));
  exchange({ test: testCredentials });
  probe(testCredentials, "test");

  expect((await callback(attempt.state, attempt.cookie)).status).toBe(200);
  const stored = await configs.get(shop.installationId, configId);
  expect(stored).toMatchObject({
    mode: "live",
    credentials: { live: credential, test: { accountId: "test-account" } },
  });
});

it("refuses to write credentials from a popup authorized before a reinstall", async () => {
  const { configId, credential } = await seedManualConfig();
  const attempt = await begin(await start({ configId }));
  const installations = createInstallations(table);
  await installations.register(shop.apiUrl, "different-app");
  await installations.confirm(shop.installationId, (await installations.get(shop.installationId))!);
  const broker = exchange({ test: testCredentials });

  try {
    expect((await callback(attempt.state, attempt.cookie)).status).toBe(409);
    expect(broker.isDone()).toBe(false);
    expect((await configs.get(shop.installationId, configId))?.credentials).toEqual({
      test: credential,
    });
  } finally {
    await installations.register(shop.apiUrl, "app-a");
    await installations.confirm(shop.installationId, (await installations.get(shop.installationId))!);
  }
});

it("rejects opening a Connect link started before a same-ID signing key change", async () => {
  const original = await register("rotated-link");
  const { state } = await start({ config: draft }, original);
  const replacement = await register("rotated-link");
  expect((await dashboard("config/reinstall", replacement, { action: "keep" })).status).toBe(204);
  const response = await dashboard("connect/begin", replacement, { state });
  expect(response.status).toBe(403);
  expect(response.headers.getSetCookie()).toEqual([]);
});

it("rejects a Connect callback authorized before a same-ID signing key change", async () => {
  const original = await register("rotated-popup");
  const { configId, credential } = await seedManualConfig("test", original);
  const attempt = await begin(await start({ configId }, original), original);
  const replacement = await register("rotated-popup");
  expect((await dashboard("config/reinstall", replacement, { action: "keep" })).status).toBe(204);
  const broker = exchange({ test: testCredentials });

  expect((await callback(attempt.state, attempt.cookie)).status).toBe(409);
  expect(broker.isDone()).toBe(false);
  expect((await configs.get(replacement.installationId, configId))?.credentials).toEqual({
    test: credential,
  });
});

it("rejects writing Connect credentials when the keys change during exchange", async () => {
  const original = await register("rotated-exchange");
  const { configId, credential } = await seedManualConfig("test", original);
  const attempt = await begin(await start({ configId }, original), original);
  const arrived = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<object>();
  nock("https://broker.example.test")
    .post("/integrations/token")
    .reply(200, () => {
      arrived.resolve();
      return resume.promise;
    });
  const provider = probe(testCredentials, "test");
  const pending = callback(attempt.state, attempt.cookie);
  try {
    await Promise.race([arrived.promise, pending.then(() => {
      throw new Error("The original popup did not reach the broker");
    })]);
    const replacement = await register("rotated-exchange");
    expect((await dashboard("config/reinstall", replacement, { action: "keep" })).status).toBe(204);
    resume.resolve({ test: testCredentials });

    expect((await pending).status).toBe(409);
    expect(provider.isDone()).toBe(true);
    expect((await configs.get(replacement.installationId, configId))?.credentials).toEqual({
      test: credential,
    });
  } finally {
    resume.resolve({ test: testCredentials });
    await pending;
  }
});

it("verifies the payment callback's v2 signature using the secret obtained from Connect", async () => {
  const { configId } = await seedManualConfig();
  const attempt = await begin(await start({ configId }));
  exchange({ test: testCredentials });
  probe(testCredentials, "test");
  expect((await callback(attempt.state, attempt.cookie)).status).toBe(200);

  const body = '{"id":"payment-with-connect-signature"}';
  const timestamp = "1700000000";
  const signature = createHmac("sha256", testCredentials.signingSecret)
    .update(`${timestamp}.${body}`)
    .digest("hex");
  const provider = nock(api, { reqheaders: { authorization: testCredentials.apiKey } })
    .get("/v1/payments/payment-with-connect-signature")
    .reply(200, {
      id: "payment-with-connect-signature",
      status: "PENDING",
      amount: 1800,
      currency: "EUR",
      livemode: false,
      accountId: "test-account",
    });
  const logs = vi.spyOn(console, "error").mockImplementation(() => {});
  const response = await fetch(`${origin}/api/callbacks/monei/${shop.installationId}/${configId}`, {
    method: "POST",
    headers: { "monei-signature": `t=${timestamp},v1=invalid,v2=${signature}` },
    body,
  });

  expect(response.status).toBe(204);
  expect(provider.isDone()).toBe(true);
  expect(logs).toHaveBeenCalledWith(expect.stringContaining('"signature":"verified"'));
});
