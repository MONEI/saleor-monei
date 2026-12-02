import { randomUUID } from "node:crypto";
import { PutCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import nock from "nock";
import { beforeAll, expect, it, vi } from "vitest";
import { createSecrets } from "../../src/crypto/secrets.ts";
import { createCustomerService } from "../../src/customers/service.ts";
import { createChannels } from "../../src/db/channels.ts";
import { createConfigs, type Mode } from "../../src/db/configs.ts";
import { createCustomers } from "../../src/db/customers.ts";
import { createSaleorClient } from "../../src/saleor/client.ts";
import { createInstallations, getInstallationId } from "../../src/db/installations.ts";
import { Deadline } from "../../src/deadline.ts";
import { createMoneiClients } from "../../src/monei/client.ts";
import { appId, env, saleorApiUrl, shop, useWebhookServer } from "./webhookServer.ts";

const { table, webhook } = useWebhookServer();
const installation = getInstallationId(saleorApiUrl);
const mappings = createCustomers(table);
const accountId = "shared-account";
const keys = { test: "pk" + "_test_customer_fixture", live: "pk" + "_live_customer_fixture" };
const channels = { test: "test-channel", live: "live-channel", empty: "empty-channel" };
const api = "https://api.monei.com";
const customerPath = "/v1/customers";
const payments = "/v1/payments";
const token = "stored-card-fixture";
const opaqueId = "be30bc79f5c72dbad523cf68d714c1b5f98b733a216c07f56d47800fd2f1bcd3";
const testCard = {
  id: token,
  sequence: false,
  paymentMethod: {
    method: "card",
    card: { brand: "visa", last4: "4406", expiration: 2050876799 },
  },
};

beforeAll(async () => {
  const configs = createConfigs(table);
  const channelMappings = createChannels(table, configs);
  const { encrypt } = createSecrets(env);
  const credentials = {
    test: { accountId, key: await encrypt(keys.test) },
    live: { accountId, key: await encrypt(keys.live) },
  };
  for (const [name, id] of Object.entries(channels)) {
    await configs.create(installation, id, {
      name,
      mode: name === "live" ? "live" : "test",
      credentials:
        name === "empty" ? { test: { ...credentials.test, accountId: "" } } : credentials,
      methods: ["card"],
      orderIdPrefix: "",
    });
    await channelMappings.set(installation, id, id);
  }
});

function globalId(type: string) {
  return Buffer.from(`${type}:${randomUUID()}`).toString("base64");
}

function buyer() {
  return {
    id: globalId("User"),
    dateJoined: "2026-11-29T11:00:00+00:00",
    email: "buyer@example.test",
    firstName: "Test",
    lastName: "Buyer",
  };
}

type Buyer = ReturnType<typeof buyer>;

function scope(user: Buyer, mode: Mode = "test", account = accountId) {
  return { saleorUserId: user.id, accountId: account, mode };
}

function save(user: Buyer, id: string, mode: Mode = "test", account = accountId) {
  return mappings.save(installation, scope(user, mode, account), {
    moneiCustomerId: id,
    dateJoined: user.dateJoined,
  });
}

function row(user: Buyer, mode: Mode = "test", account = accountId) {
  return mappings.get(installation, scope(user, mode, account));
}

function monei(mode: Mode = "test") {
  return nock(api, { reqheaders: { authorization: keys[mode] } });
}

function identity(user: Buyer, current: { id: string; dateJoined: string } | null = user) {
  return nock(shop, { reqheaders: { authorization: "Bearer test-installation" } })
    .post("/graphql/", { query: /query ReadCustomerIdentity/, variables: { id: user.id } })
    .reply(200, { data: { user: current } });
}

function createdPayment(
  mock: nock.Scope,
  fields: Record<string, unknown>,
  id: string = randomUUID(),
) {
  return mock
    .post(payments, (body) => {
      for (const [key, value] of Object.entries(fields)) {
        if (value === undefined) expect(body).not.toHaveProperty(key);
        else expect(body[key]).toEqual(value);
      }
      return true;
    })
    .reply(200, { id, status: "SUCCEEDED", amount: 1800, currency: "EUR" });
}

async function initialize(
  user?: Buyer,
  { channel = channels.test, principal = user?.id, data = {} } = {},
) {
  const response = await webhook("transaction-initialize-session", {
    action: { actionType: "CHARGE", currency: "EUR", amount: 18 },
    issuingPrincipal: principal ? { __typename: "User", id: principal } : null,
    transaction: { id: globalId("TransactionItem"), chargedAmount: { amount: 0 } },
    sourceObject: {
      __typename: "Checkout",
      id: globalId("Checkout"),
      channel: { id: channel, slug: "eur" },
      user,
    },
    data: { method: "card", flow: "onsite", returnUrl: "https://store.example.test/", ...data },
  });
  expect(response.status).toBe(200);
  return response.json();
}

async function list(user: Buyer) {
  const response = await webhook("list-stored-payment-methods", {
    user,
    channel: { id: channels.test },
  });
  expect(response.status).toBe(200);
  return response.json();
}

async function deleteCard(user: Buyer, paymentMethodId = opaqueId) {
  const response = await webhook("stored-payment-method-delete-requested", {
    user,
    channel: { id: channels.test },
    paymentMethodId,
  });
  expect(response.status).toBe(200);
  return response.json();
}

async function erasure(user: Buyer, event = "customer-deleted") {
  expect((await webhook(event, { user })).status).toBe(204);
}

function watchLogs(level: "error" | "debug" = "error") {
  return vi.spyOn(console, level).mockImplementation(() => {});
}

function watchCustomerCalls() {
  const requests: string[] = [];
  const watch = nock(api).persist();
  watch.on("request", (request) => requests.push(request.method));
  watch.post(customerPath).reply(500);
  watch.get(/^\/v1\/customers\//).reply(500);
  watch.delete(/^\/v1\/customers\//).reply(500);
  return requests;
}

it("does not create unmapped MONEI customers for guests", async () => {
  const requests = watchCustomerCalls();
  const payment = createdPayment(monei(), { customerId: undefined });
  expect(await initialize()).toMatchObject({ result: "CHARGE_SUCCESS" });
  expect(payment.isDone()).toBe(true);
  expect(requests).toEqual([]);
});

it("reuses a matching customer instead of creating duplicates on subsequent payments", async () => {
  const user = buyer();
  await save(user, "linked");
  const requests = watchCustomerCalls();
  const payment = createdPayment(monei(), { customerId: "linked" });
  expect(await initialize(user)).toMatchObject({ result: "CHARGE_SUCCESS" });
  expect(payment.isDone()).toBe(true);
  expect(requests).toEqual([]);
});

it("keeps checkout payable after a customer connection error without saving an empty ID", async () => {
  const user = buyer();
  const logs = watchLogs();
  const mock = monei().post(customerPath).replyWithError(new Error("Connection reset"));
  createdPayment(mock, { customerId: undefined, generatePaymentToken: undefined });
  expect(await initialize(user, { data: { saveCard: true } })).toMatchObject({
    result: "CHARGE_SUCCESS",
  });
  expect(mock.isDone()).toBe(true);
  expect(await row(user)).toBeUndefined();
  expect(logs).toHaveBeenCalledWith(expect.stringContaining('"event":"customer_link_failed"'));
});

it("uses the live key and a new customer when the same account has a test mapping", async () => {
  const user = buyer();
  await save(user, "test-only");
  const verification = identity(user);
  const mock = monei("live").post(customerPath).reply(200, { id: "live-only" });
  createdPayment(mock, { customerId: "live-only" });
  expect(await initialize(user, { channel: channels.live })).toMatchObject({
    result: "CHARGE_SUCCESS",
  });
  expect(mock.isDone() && verification.isDone()).toBe(true);
  expect(await row(user)).toMatchObject({ moneiCustomerId: "test-only" });
  expect(await row(user, "live")).toMatchObject({ moneiCustomerId: "live-only" });
});

it("distinguishes a vanished card from a vanished customer and retains mappings after delete failures", async () => {
  const user = buyer();
  await save(user, "card-owner");
  await save(user, "customer-to-retain", "live");
  const debug = watchLogs("debug");
  const errors = watchLogs();
  const test = monei()
    .get(`${customerPath}/card-owner/payment-methods`)
    .reply(200, [testCard])
    .delete(`${customerPath}/card-owner/payment-methods/${token}`)
    .reply(404)
    .delete(`${customerPath}/card-owner`)
    .reply(404);
  const live = monei("live").delete(`${customerPath}/customer-to-retain`).reply(500);

  expect(await deleteCard(user)).toEqual({ result: "SUCCESSFULLY_DELETED" });
  expect(await row(user)).toMatchObject({ moneiCustomerId: "card-owner" });
  expect((await webhook("customer-deleted", { user })).status).toBe(503);
  expect(await row(user)).toBeUndefined();
  expect(await row(user, "live")).toMatchObject({ moneiCustomerId: "customer-to-retain" });
  expect(test.isDone() && live.isDone()).toBe(true);
  expect(debug.mock.calls.map(([line]) => JSON.parse(line).event)).toEqual([
    "customer_card_already_deleted",
    "customer_already_deleted",
  ]);
  expect(JSON.parse(errors.mock.calls[0][0])).toMatchObject({
    level: "error",
    accountId,
    mode: "live",
    moneiCustomerId: "customer-to-retain",
  });

  const retry = monei("live").delete(`${customerPath}/customer-to-retain`).reply(200, {});
  await erasure(user);
  expect(retry.isDone()).toBe(true);
  expect(await row(user, "live")).toBeUndefined();
});

async function seedErasureKey(configId: string, accountId: string, apiKey: string) {
  const configs = createConfigs(table);
  await configs.create(installation, configId, {
    name: "Erasure",
    mode: "test",
    credentials: { test: { accountId, key: await createSecrets(env).encrypt(apiKey) } },
    methods: ["card"],
    orderIdPrefix: "",
  });
  return configs;
}

it("prefers an active erasure key to a soft-deleted key for the same account", async () => {
  const user = buyer();
  const account = "erasure-active";
  const deletedKey = "pk" + "_fixture_deleted_erasure";
  const activeKey = "pk" + "_fixture_active_erasure";
  const configs = await seedErasureKey("erasure-active-1", account, deletedKey);
  await configs.softDelete(
    installation,
    "erasure-active-1",
    createInstallations(table).buildWriteCheck(installation, { appId }),
  );
  await seedErasureKey("erasure-active-2", account, activeKey);
  await save(user, "prefer-active", "test", account);

  const deleted = nock(api, { reqheaders: { authorization: deletedKey } })
    .delete(`${customerPath}/prefer-active`).reply(401);
  const active = nock(api, { reqheaders: { authorization: activeKey } })
    .delete(`${customerPath}/prefer-active`).reply(200, {});
  await erasure(user);

  expect(active.isDone()).toBe(true);
  expect(deleted.isDone()).toBe(false);
  expect(await row(user, "test", account)).toBeUndefined();
});

it("tries another key for the same account and mode after an erasure authorization refusal", async () => {
  const user = buyer();
  const account = "erasure-fallback";
  const revokedKey = "pk" + "_fixture_revoked_erasure";
  const fallbackKey = "pk" + "_fixture_fallback_erasure";
  await seedErasureKey("erasure-fallback-1", account, revokedKey);
  await seedErasureKey("erasure-fallback-2", account, fallbackKey);
  await save(user, "erase-with-fallback", "test", account);

  const revoked = nock(api, { reqheaders: { authorization: revokedKey } })
    .delete(`${customerPath}/erase-with-fallback`).reply(403);
  const fallback = nock(api, { reqheaders: { authorization: fallbackKey } })
    .delete(`${customerPath}/erase-with-fallback`).reply(200, {});
  await erasure(user);

  expect(revoked.isDone() && fallback.isDone()).toBe(true);
  expect(await row(user, "test", account)).toBeUndefined();
});

it("requires a fresh card when the saved card’s customer disappears between listing and payment", async () => {
  const user = buyer();
  await save(user, "deleted-saved-card-owner");
  const stale = monei()
    .get(`${customerPath}/deleted-saved-card-owner/payment-methods`)
    .reply(200, [testCard])
    .post(payments, (body) => body.customerId === "deleted-saved-card-owner" && body.paymentToken === token)
    .reply(404, { statusCode: 404, message: "Customer not found" });
  const retry = monei().post(payments).reply(500);

  expect(await initialize(user, { data: { storedPaymentMethodId: opaqueId } })).toEqual({
    result: "CHARGE_FAILURE",
    message: "This saved card is unavailable. Enter a new card.",
  });
  expect(stale.isDone()).toBe(true);
  expect(retry.isDone()).toBe(false);
  expect(await row(user)).toBeUndefined();
});

it("recovers from a customer deleted at MONEI by retrying once without the stale ID", async () => {
  const user = buyer();
  await save(user, "stale");
  const mock = monei()
    .post(payments, (body) => body.customerId === "stale")
    .reply(404, { statusCode: 404, message: "Customer not found" });
  createdPayment(mock, { customerId: undefined, generatePaymentToken: undefined });
  expect(await initialize(user, { data: { saveCard: true } })).toMatchObject({
    result: "CHARGE_SUCCESS",
  });
  expect(mock.isDone()).toBe(true);
  expect(await row(user)).toBeUndefined();
});

it("keeps a concurrently replaced mapping and handles a failed stale-customer retry as a payment refusal", async () => {
  const user = buyer();
  await save(user, "old-mapping");
  watchLogs();
  const mock = monei()
    .post(payments, (body) => body.customerId === "old-mapping")
    .reply(404, async () => {
      await mappings.save(
        installation,
        scope(user),
        {
          dateJoined: user.dateJoined,
          moneiCustomerId: "new-mapping",
        },
        "old-mapping",
      );
      return { statusCode: 404, message: "Customer not found" };
    })
    .post(payments, (body) => !("customerId" in body))
    .reply(404, { statusCode: 404, message: "Customer not found" });
  expect(await initialize(user)).toEqual({
    result: "CHARGE_FAILURE",
    message: "Customer not found",
  });
  expect(mock.isDone()).toBe(true);
  expect(await row(user)).toMatchObject({ moneiCustomerId: "new-mapping" });
});

it.each([
  { status: 404, message: "Payment not found", linked: true },
  { status: 400, message: "Customer not found", linked: true },
  { status: 404, message: "Customer not found", linked: false },
])(
  "does not retry HTTP $status with '$message' and linked=$linked",
  async ({ status, message, linked }) => {
    const user = linked ? buyer() : undefined;
    if (user) await save(user, "keep-link");
    watchLogs();
    const mock = monei().post(payments).reply(status, { statusCode: 404, message });
    const unexpected: string[] = [];
    monei()
      .post(payments)
      .optionally()
      .reply(500, () => unexpected.push("create"));
    expect(await initialize(user)).toEqual({ result: "CHARGE_FAILURE", message });
    expect(mock.isDone()).toBe(true);
    expect(unexpected).toEqual([]);
    if (user) expect(await row(user)).toMatchObject({ moneiCustomerId: "keep-link" });
  },
);

it("deletes each mode with its own key and keeps an unmatched mapping for manual erasure", async () => {
  const user = buyer();
  await save(user, "test-customer");
  await save(user, "live-customer", "live");
  await save(user, "unmatched", "test", "unconfigured");
  const logs = watchLogs();
  const test = monei().delete(`${customerPath}/test-customer`).reply(200, {});
  const live = monei("live").delete(`${customerPath}/live-customer`).reply(200, {});
  await erasure(user);
  expect(test.isDone() && live.isDone()).toBe(true);
  expect(await mappings.list(installation, user.id)).toEqual([
    {
      accountId: "unconfigured",
      mode: "test",
      dateJoined: user.dateJoined,
      moneiCustomerId: "unmatched",
    },
  ]);
  expect(logs).toHaveBeenCalledWith(expect.stringContaining('"moneiCustomerId":"unmatched"'));
});

it("links a buyer without sending an empty phone and requests tokenization only with their customer ID", async () => {
  const user = buyer();
  const verification = identity(user);
  const mock = monei()
    .post(customerPath, {
      email: user.email,
      name: "Test Buyer",
      metadata: { platform: "saleor", platformCustomerId: user.id },
    })
    .reply(200, { id: "created" });
  createdPayment(mock, { customerId: "created", generatePaymentToken: true });
  expect(await initialize(user, { data: { saveCard: true } })).toMatchObject({
    result: "CHARGE_SUCCESS",
  });
  expect(mock.isDone() && verification.isDone()).toBe(true);
  expect(await row(user)).toMatchObject({
    moneiCustomerId: "created",
    dateJoined: user.dateJoined,
  });
});

it("deletes the extra MONEI customer after two first payments race to save the mapping", async () => {
  const user = buyer();
  const arrived = Promise.withResolvers<void>();
  const response = Promise.withResolvers<{ id: string }>();
  const verification = identity(user);
  const mock = monei()
    .post(customerPath)
    .reply(200, async () => {
      arrived.resolve();
      return response.promise;
    })
    .post(customerPath)
    .reply(200, { id: "winner" });
  createdPayment(mock, { customerId: "winner" }, "winning-payment");
  mock.delete(`${customerPath}/loser`).reply(200, {});
  createdPayment(mock, { customerId: "winner" }, "losing-payment");

  const pending = initialize(user);
  await arrived.promise;
  try {
    expect(await initialize(user)).toMatchObject({ pspReference: "winning-payment" });
  } finally {
    response.resolve({ id: "loser" });
  }
  expect(await pending).toMatchObject({ pspReference: "losing-payment" });
  expect(mock.isDone() && verification.isDone()).toBe(true);
  expect(await row(user)).toMatchObject({ moneiCustomerId: "winner" });
});

it("cleans up an orphan customer when its mapping write fails", async () => {
  const user = buyer();
  const client = table.getDocumentClient();
  const send = client.send.bind(client);
  vi.spyOn(client, "send").mockImplementation((command) => {
    if (command instanceof PutCommand && String(command.input.Item?.SK).startsWith("CUSTOMER#")) {
      return Promise.reject(new Error("Customer mapping write failed"));
    }
    return send(command);
  });
  watchLogs();
  const mock = monei()
    .post(customerPath)
    .reply(200, { id: "orphan" })
    .delete(`${customerPath}/orphan`)
    .reply(200, {});
  createdPayment(mock, { customerId: undefined });
  expect(await initialize(user)).toMatchObject({ result: "CHARGE_SUCCESS" });
  expect(mock.isDone()).toBe(true);
  expect(await row(user)).toBeUndefined();
});

it("does not contact MONEI when deleting a card for an unlinked buyer", async () => {
  const requests = watchCustomerCalls();
  expect(await deleteCard(buyer())).toEqual({ result: "FAILED_TO_DELETE" });
  expect(requests).toEqual([]);
});

it("avoids creating a mapping that an empty account ID could never erase", async () => {
  const user = buyer();
  const requests = watchCustomerCalls();
  const debug = watchLogs("debug");
  const payment = createdPayment(monei(), { customerId: undefined });
  expect(await initialize(user, { channel: channels.empty })).toMatchObject({
    result: "CHARGE_SUCCESS",
  });
  expect(payment.isDone()).toBe(true);
  expect(requests).toEqual([]);
  expect(await mappings.list(installation, user.id)).toEqual([]);
  expect(debug).toHaveBeenCalledWith(expect.stringContaining("customer_account_unavailable"));
});

it("erases a customer created after the buyer deletion webhook found no mapping", async () => {
  const user = buyer();
  const arrived = Promise.withResolvers<void>();
  const response = Promise.withResolvers<{ id: string }>();
  const verification = identity(user, null);
  const mock = monei()
    .post(customerPath)
    .reply(200, async () => {
      arrived.resolve();
      return response.promise;
    })
    .delete(`${customerPath}/created-after-delete`)
    .reply(200, {});
  createdPayment(mock, { customerId: undefined });
  const pending = initialize(user);
  await arrived.promise;
  try {
    await erasure(user);
    expect(await row(user)).toBeUndefined();
  } finally {
    response.resolve({ id: "created-after-delete" });
  }
  expect(await pending).toMatchObject({ result: "CHARGE_SUCCESS" });
  expect(mock.isDone() && verification.isDone()).toBe(true);
  expect(await row(user)).toBeUndefined();
});

it("reserves time to delete a customer when its Saleor identity recheck times out", async () => {
  const user = buyer();
  watchLogs();
  const fetch = globalThis.fetch;
  let identityRequested = false;
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    if (input !== saleorApiUrl) return fetch(input, init);
    identityRequested = true;
    const signal = init?.signal;
    if (!signal) throw new Error("Identity recheck is missing a deadline");
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  const created = monei()
    .post(customerPath)
    .reply(200, { id: "identity-timeout" })
    .delete(`${customerPath}/identity-timeout`)
    .reply(200, {});
  const service = createCustomerService(mappings, createConfigs(table), createSecrets(env), createSaleorClient(env));

  await expect(
    service.getOrCreateCustomerId(
      {
        installationId: installation,
        scope: scope(user),
        user,
        monei: createMoneiClients()(keys.test),
      },
      {},
      { saleorApiUrl, appId: "customer-identity", token: "test-installation" },
      new Deadline(2_500),
    ),
  ).resolves.toBeUndefined();
  expect(identityRequested && created.isDone()).toBe(true);
  expect(await row(user)).toBeUndefined();
});

it("keeps a mapping for erasure when cleanup after the identity recheck fails", async () => {
  const user = buyer();
  watchLogs();
  const verification = identity(user, null);
  const failingCleanup = monei()
    .post(customerPath)
    .reply(200, { id: "cleanup-failed" })
    .delete(`${customerPath}/cleanup-failed`)
    .reply(500);
  createdPayment(failingCleanup, { customerId: undefined });
  expect(await initialize(user)).toMatchObject({ result: "CHARGE_SUCCESS" });
  expect(verification.isDone() && failingCleanup.isDone()).toBe(true);
  expect(await row(user)).toMatchObject({ moneiCustomerId: "cleanup-failed" });

  const retry = monei().delete(`${customerPath}/cleanup-failed`).reply(200, {});
  await erasure(user);
  expect(retry.isDone()).toBe(true);
  expect(await row(user)).toBeUndefined();
});

it("exposes only the opaque ID and display fields and hides MONEI sequences", async () => {
  const user = buyer();
  await save(user, "listed");
  const mock = monei()
    .get(`${customerPath}/listed/payment-methods`)
    .reply(200, [testCard, { ...testCard, id: "sequence-id", sequence: true }]);
  expect(await list(user)).toEqual({
    paymentMethods: [
      {
        id: opaqueId,
        type: "card",
        name: "visa •••• 4406",
        supportedPaymentFlows: ["INTERACTIVE"],
        creditCardInfo: { brand: "visa", lastDigits: "4406", expMonth: 12, expYear: 2034 },
      },
    ],
  });
  expect(mock.isDone()).toBe(true);
});

it("refuses a saved-card ID outside the buyer's wallet before creating a payment", async () => {
  const user = buyer();
  await save(user, "buyer-wallet");
  const wallet = monei().get(`${customerPath}/buyer-wallet/payment-methods`).reply(200, []);
  const unexpected: string[] = [];
  monei()
    .post(payments)
    .optionally()
    .reply(500, () => unexpected.push("create"));
  expect(await initialize(user, { data: { storedPaymentMethodId: opaqueId } })).toEqual({
    result: "CHARGE_FAILURE",
    message: "This saved card is unavailable.",
  });
  expect(wallet.isDone()).toBe(true);
  expect(unexpected).toEqual([]);
});

it("starts a saved-card challenge using the owner's MONEI token and returns payment details alone", async () => {
  const user = buyer();
  await save(user, "owner");
  const redirectUrl = "https://pay.example.test/payments/challenged-payment/challenge";
  const mock = monei()
    .get(`${customerPath}/owner/payment-methods`)
    .reply(200, [testCard])
    .post(payments, (body) => body.customerId === "owner" && body.paymentToken === token)
    .reply(200, {
      id: "challenged-payment",
      status: "PENDING",
      amount: 1800,
      currency: "EUR",
      nextAction: { type: "CHALLENGE", redirectUrl },
    });

  expect(await initialize(user, { data: { storedPaymentMethodId: opaqueId } })).toEqual({
    result: "CHARGE_ACTION_REQUIRED",
    amount: 18,
    pspReference: "challenged-payment",
    data: { paymentId: "challenged-payment", redirectUrl },
  });
  expect(mock.isDone()).toBe(true);
});

it("ignores another principal's attempt to save a card into the checkout owner's wallet", async () => {
  const user = buyer();
  await save(user, "owner");
  const logs = watchLogs();
  const payment = createdPayment(monei(), { customerId: "owner", generatePaymentToken: undefined });
  expect(await initialize(user, { principal: buyer().id, data: { saveCard: true } })).toMatchObject(
    { result: "CHARGE_SUCCESS" },
  );
  expect(payment.isDone()).toBe(true);
  expect(logs).toHaveBeenCalledWith(expect.stringContaining("saved_card_options_ignored"));
});

it("ignores a saved-card ID supplied by a principal other than the checkout owner", async () => {
  const user = buyer();
  await save(user, "owner");
  const requests = watchCustomerCalls();
  watchLogs();
  const payment = createdPayment(monei(), { customerId: "owner", paymentToken: undefined });
  expect(
    await initialize(user, { principal: buyer().id, data: { storedPaymentMethodId: opaqueId } }),
  ).toMatchObject({ result: "CHARGE_SUCCESS" });
  expect(payment.isDone()).toBe(true);
  expect(requests).toEqual([]);
});

it("isolates old cards after a Saleor URL is reused and replaces the mapping without erasing its previous customer", async () => {
  const oldUser = buyer();
  const user = { ...oldUser, dateJoined: "2026-11-30T12:00:00+00:00" };
  await save(oldUser, "previous-person");
  const logs = watchLogs();
  const requests = watchCustomerCalls();
  expect(await list(user)).toEqual({ paymentMethods: [] });
  expect(await initialize(user, { data: { storedPaymentMethodId: opaqueId } })).toMatchObject({
    result: "CHARGE_FAILURE",
  });
  expect(JSON.parse(logs.mock.calls[0][0])).toMatchObject({
    level: "critical",
    moneiCustomerId: "previous-person",
  });
  await erasure(user);
  expect(await row(user)).toMatchObject({ moneiCustomerId: "previous-person" });
  expect(JSON.parse(logs.mock.calls.at(-1)![0])).toMatchObject({
    level: "error",
    event: "customer_delete_identity_changed",
    moneiCustomerId: "previous-person",
  });
  expect(requests).toEqual([]);
  nock.cleanAll();

  const verification = identity(user);
  const mock = monei().post(customerPath).reply(200, { id: "new-person" });
  createdPayment(mock, { customerId: "new-person", generatePaymentToken: true });
  const laterCalls = watchCustomerCalls();
  expect(await initialize(user, { data: { saveCard: true } })).toMatchObject({
    result: "CHARGE_SUCCESS",
  });
  expect(mock.isDone() && verification.isDone()).toBe(true);
  expect(await row(user)).toMatchObject({
    moneiCustomerId: "new-person",
    dateJoined: user.dateJoined,
  });
  expect(laterCalls).toEqual([]);
});

it("refuses to delete an opaque ID absent from the requesting buyer's wallet", async () => {
  const user = buyer();
  await save(user, "buyer-wallet");
  const wallet = monei().get(`${customerPath}/buyer-wallet/payment-methods`).reply(200, []);
  const requests = watchCustomerCalls();
  expect(await deleteCard(user)).toEqual({ result: "FAILED_TO_DELETE" });
  expect(wallet.isDone()).toBe(true);
  expect(requests).toEqual([]);
});

it("shows an empty wallet when MONEI list fails", async () => {
  const user = buyer();
  await save(user, "unavailable-wallet");
  const logs = watchLogs();
  const mock = monei().get(`${customerPath}/unavailable-wallet/payment-methods`).reply(500);
  expect(await list(user)).toEqual({ paymentMethods: [] });
  expect(mock.isDone()).toBe(true);
  expect(logs).toHaveBeenCalledWith(expect.stringContaining("customer_card_list_failed"));
});

it("erases the MONEI customer when a buyer deletes their own Saleor account", async () => {
  const user = buyer();
  await save(user, "self-deleted");
  const mock = monei().delete(`${customerPath}/self-deleted`).reply(200, {});
  await erasure(user, "account-deleted");
  expect(mock.isDone()).toBe(true);
  expect(await row(user)).toBeUndefined();
});

it("asks Saleor to redeliver account erasure after the mapping query fails", async () => {
  watchLogs();
  const user = buyer();
  await save(user, "erasure-read-outage");
  const client = table.getDocumentClient();
  const send = client.send.bind(client);
  const outage = vi.spyOn(client, "send").mockImplementation((command) => {
    if (command instanceof QueryCommand) return Promise.reject(new Error("DynamoDB unavailable"));
    return send(command);
  });
  const deletion = monei().delete(`${customerPath}/erasure-read-outage`).reply(200, {});
  expect((await webhook("account-deleted", { user })).status).toBe(503);
  expect(deletion.isDone()).toBe(false);
  expect(await row(user)).toMatchObject({ moneiCustomerId: "erasure-read-outage" });

  outage.mockRestore();
  await erasure(user, "account-deleted");
  expect(deletion.isDone()).toBe(true);
  expect(await row(user)).toBeUndefined();
});

it("leaves time for payment create by skipping customer linking below six seconds", async () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const client = table.getDocumentClient();
  const send = client.send.bind(client);
  vi.spyOn(client, "send").mockImplementation((command) => {
    if (
      command instanceof PutCommand &&
      String(command.input.Item?.SK).startsWith("TRANSACTION#")
    ) {
      vi.advanceTimersByTime(10_000);
    }
    return send(command);
  });
  const requests = watchCustomerCalls();
  const payment = createdPayment(monei(), {
    customerId: undefined,
    generatePaymentToken: undefined,
  });
  expect(await initialize(buyer(), { data: { saveCard: true } })).toMatchObject({
    result: "CHARGE_SUCCESS",
  });
  expect(payment.isDone()).toBe(true);
  expect(requests).toEqual([]);
});
