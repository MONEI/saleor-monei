import { randomUUID } from "node:crypto";
import { PutCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import nock from "nock";
import { beforeAll, expect, it, vi } from "vitest";
import { createSecrets } from "../../src/crypto/secrets.ts";
import { createChannels } from "../../src/db/channels.ts";
import { createConfigs } from "../../src/db/configs.ts";
import {
  createInstallations,
  getInstallationId,
  getInstallationPartition,
} from "../../src/db/installations.ts";
import { createTransactions } from "../../src/db/transactions.ts";
import { appId, env, saleorApiUrl, useWebhookServer } from "./webhookServer.ts";

const { table, register, webhook } = useWebhookServer();
const transactions = createTransactions(table);
const installationId = getInstallationId(saleorApiUrl);
const key = "pk" + "_test_webhook_fixture";
const email = "buyer@example.test";
const configId = "payment-config";
const accountId = "test-account";
const channel = { id: "eur-channel", slug: "eur-charge", currencyCode: "EUR" };
const api = "https://api.monei.com";
const payments = "/v1/payments";
const returnUrl = "https://store.example.test/return";
const redirectUrl = "https://pay.example.test/checkout";
const unavailable = "This payment method is unavailable for the checkout.";
const pending = { result: "CHARGE_ACTION_REQUIRED", data: { pending: true } };

beforeAll(async () => {
  const configs = createConfigs(table);
  await configs.create(installationId, configId, {
    name: "Payments",
    mode: "test",
    credentials: { test: { accountId, key: await createSecrets(env).encrypt(key) } },
    methods: ["card", "bizum"],
    orderIdPrefix: "shop-",
  });
  await createChannels(table, configs).set(installationId, channel.id, configId);
});

function globalId(type: string, id: string = randomUUID()) {
  return Buffer.from(`${type}:${id}`).toString("base64");
}

function checkout(uuid: string = randomUUID()) {
  return {
    uuid,
    event: { __typename: "Checkout", id: globalId("Checkout", uuid), email, channel },
  };
}

function initEvent(
  source = checkout().event,
  data = { method: "card", flow: "hosted", returnUrl },
) {
  return {
    sourceObject: source,
    action: { actionType: "CHARGE", currency: "EUR", amount: 18 },
    transaction: { id: globalId("TransactionItem"), chargedAmount: { amount: 0 } },
    data,
  };
}

async function post(event: string, payload: object) {
  const response = await webhook(event, payload);
  expect(response.status).toBe(200);
  return response.json();
}

function initialize(payload = initEvent()) {
  return post("transaction-initialize-session", payload);
}

function process(id: string, data?: unknown) {
  return post("transaction-process-session", {
    action: { actionType: "CHARGE" },
    transaction: { id, chargedAmount: { amount: 0 } },
    data,
  });
}

function gateway(currencyCode: string, channelId = channel.id) {
  return post("payment-gateway-initialize-session", {
    sourceObject: { channel: { id: channelId, currencyCode } },
  });
}

function payment(id: string, status: string, details = {}) {
  return { id, status, amount: 1800, currency: "EUR", ...details };
}

function pendingPayment(id: string) {
  return payment(id, "PENDING", { nextAction: { redirectUrl } });
}

function monei() {
  return nock(api, { reqheaders: { authorization: key } });
}

function providerError(statusCode: number, message: string) {
  return { status: "ERROR", statusCode, message };
}

async function intent(id: string, account = accountId) {
  await transactions.createIntent(installationId, id, {
    configId,
    accountId: account,
    mode: "test",
    actionType: "CHARGE",
    orderId: "test-order",
    amount: 1800,
  });
}

async function boundIntent(paymentId: string, sourceUuid?: string, account = accountId) {
  const id = globalId("TransactionItem");
  await intent(id, account);
  await transactions.bindPayment(installationId, {
    saleorTransactionId: id,
    moneiPaymentId: paymentId,
    configId,
    sourceUuid,
  });
  return id;
}

function watchRequests() {
  const requests: string[] = [];
  const scope = nock(api).persist();
  scope.on("request", (request) => requests.push(new URL(request.url).pathname));
  scope.post(payments).reply(500);
  scope.get(/^\/v1\/payments\//).reply(500);
  scope.post(/^\/v1\/payments\//).reply(500);
  return requests;
}

function watchLogs() {
  return vi.spyOn(console, "error").mockImplementation(() => {});
}

it("reports a create that returns FAILED with the MONEI status message", async () => {
  const mock = monei()
    .post(payments, (body) => {
      expect(body).toMatchObject({
        orderId: "shop-0bf04d83da4e4b2bb5a6a8113f721611",
        amount: 1800,
      });
      return true;
    })
    .reply(200, payment("failed", "FAILED", { statusMessage: "Card declined" }));
  const source = checkout("0bf04d83-da4e-4b2b-b5a6-a8113f721611");
  expect(await initialize(initEvent(source.event))).toMatchObject({
    result: "CHARGE_FAILURE",
    pspReference: "failed",
    message: "Card declined",
  });
  expect(mock.isDone()).toBe(true);
});

it("turns a duplicate order refusal into a terminal checkout-level message", async () => {
  watchLogs();
  const mock = monei()
    .post(payments)
    .reply(400, providerError(400, 'The order "123" has already been paid'));
  const event = initEvent();
  const failure = {
    result: "CHARGE_FAILURE",
    message: "A payment for this checkout is in progress or already paid.",
  };
  expect(await initialize(event)).toEqual(failure);
  expect(await initialize(event)).toEqual(failure);
  expect(await process(event.transaction.id)).toEqual(failure);
  expect(mock.isDone()).toBe(true);
});

it("aborts an unanswered create within the remaining budget, leaving the outcome pending", async () => {
  watchLogs();
  vi.useFakeTimers({ toFake: ["performance"] });
  const client = table.getDocumentClient();
  const send = client.send.bind(client);
  vi.spyOn(client, "send").mockImplementation((command) => {
    if (command instanceof PutCommand) vi.advanceTimersByTime(12_000);
    return send(command);
  });

  const mock = monei().post(payments).delay(4_000).reply(200, pendingPayment("unanswered"));
  const started = Date.now();
  expect(await initialize()).toEqual(pending);
  expect(Date.now() - started).toBeLessThan(3_000);
  expect(mock.isDone()).toBe(true);
});

it("fetches a replayed transaction's bound payment instead of creating a second one", async () => {
  const event = initEvent();
  await intent(event.transaction.id);
  await transactions.bindPayment(installationId, {
    saleorTransactionId: event.transaction.id,
    configId,
    moneiPaymentId: "bound",
  });
  const mock = monei().get(`${payments}/bound`).reply(200, payment("bound", "SUCCEEDED"));
  expect(await initialize(event)).toEqual({
    result: "CHARGE_SUCCESS",
    pspReference: "bound",
    amount: 18,
    actions: ["REFUND"],
  });
  expect(mock.isDone()).toBe(true);
});

it("replays a bound payment after its channel mapping is removed", async () => {
  const event = initEvent(checkout().event);
  const configs = createConfigs(table);
  const channels = createChannels(table, configs);
  const installation = createInstallations(table);
  const mock = monei()
    .post(payments)
    .reply(200, pendingPayment("pending-before-unmap"))
    .get(`${payments}/pending-before-unmap`)
    .reply(200, payment("pending-before-unmap", "SUCCEEDED"));

  expect(await initialize(event)).toMatchObject({ pspReference: "pending-before-unmap" });
  await channels.remove(
    installationId,
    channel.id,
    configId,
    installation.buildWriteCheck(installationId, { appId }),
  );
  try {
    expect(await initialize(event)).toMatchObject({
      result: "CHARGE_SUCCESS",
      pspReference: "pending-before-unmap",
    });
    expect(mock.isDone()).toBe(true);
  } finally {
    await channels.set(installationId, channel.id, configId);
  }
});

it("cancels an older PENDING card payment before creating another for the checkout", async () => {
  const source = checkout();
  const old = monei().post(payments).reply(200, pendingPayment("older-pending"));
  expect(await initialize(initEvent(source.event))).toMatchObject({
    pspReference: "older-pending",
  });
  expect(old.isDone()).toBe(true);

  const requests: string[] = [];
  const next = monei()
    .get(`${payments}/older-pending`)
    .reply(200, pendingPayment("older-pending"))
    .post(`${payments}/older-pending/cancel`)
    .reply(200, payment("older-pending", "CANCELED"))
    .post(payments)
    .reply(200, pendingPayment("new-pending"));
  next.on("request", (request) => requests.push(new URL(request.url).pathname));
  expect(await initialize(initEvent(source.event))).toMatchObject({ pspReference: "new-pending" });
  expect(requests).toEqual([
    "/v1/payments/older-pending",
    "/v1/payments/older-pending/cancel",
    "/v1/payments",
  ]);
  expect(await transactions.listCheckoutPayments(installationId, source.uuid)).toEqual([
    "new-pending",
  ]);
});

it("refuses a second payment when MONEI cannot cancel the first at the processor", async () => {
  const source = checkout();
  await boundIntent("at-processor", source.uuid);
  const older = monei()
    .get(`${payments}/at-processor`)
    .reply(200, pendingPayment("at-processor"))
    .post(`${payments}/at-processor/cancel`)
    .reply(409, providerError(409, "Request already in progress"));
  const requests = watchRequests();
  expect(await initialize(initEvent(source.event))).toEqual({
    result: "CHARGE_FAILURE",
    message: "A payment for this checkout is in progress.",
  });
  expect(older.isDone()).toBe(true);
  expect(requests).toEqual([]);
});

it("refuses a second payment for a checkout with a successful earlier payment", async () => {
  const source = checkout();
  await boundIntent("paid", source.uuid);
  const older = monei().get(`${payments}/paid`).reply(200, payment("paid", "SUCCEEDED"));
  const requests = watchRequests();
  expect(await initialize(initEvent(source.event))).toEqual({
    result: "CHARGE_FAILURE",
    message: "This checkout is already paid.",
  });
  expect(older.isDone()).toBe(true);
  expect(requests).toEqual([]);
});

it("prunes three FAILED attempts without cancel calls before creating a new payment", async () => {
  const source = checkout();
  const older = monei();
  for (const id of ["failed-one", "failed-two", "failed-three"]) {
    await boundIntent(id, source.uuid);
    older.get(`${payments}/${id}`).reply(200, payment(id, "FAILED"));
  }
  const next = monei().post(payments).reply(200, pendingPayment("after-failures"));
  const requests = watchRequests();
  expect(await initialize(initEvent(source.event))).toMatchObject({
    pspReference: "after-failures",
  });
  expect(older.isDone() && next.isDone()).toBe(true);
  expect(requests).toEqual([]);
  expect(await transactions.listCheckoutPayments(installationId, source.uuid)).toEqual([
    "after-failures",
  ]);
});

it("returns pending on an init replay before any payment ID was bound", async () => {
  const event = initEvent();
  await intent(event.transaction.id);
  const requests = watchRequests();
  expect(await initialize(event)).toEqual(pending);
  expect(requests).toEqual([]);
});

it("keeps a successful create recoverable when the payment binding write fails", async () => {
  const event = initEvent();
  const logs = watchLogs();
  const client = table.getDocumentClient();
  const send = client.send.bind(client);
  vi.spyOn(client, "send").mockImplementation((command) => {
    if (command instanceof TransactWriteCommand)
      return Promise.reject(new Error("write unavailable"));
    return send(command);
  });
  const mock = monei()
    .post(payments, (body) => {
      expect(body.metadata).toEqual({
        configId,
        installationId,
        saleorTransactionId: event.transaction.id,
      });
      return true;
    })
    .reply(200, payment("unbound", "SUCCEEDED"));

  expect(await initialize(event)).toEqual(pending);
  expect(mock.isDone()).toBe(true);
  expect(JSON.parse(logs.mock.calls[0][0])).toMatchObject({
    level: "critical",
    event: "payment_binding_failed",
    paymentId: "unbound",
  });
});

it("processes the recorded MONEI ID even when storefront data names another payment", async () => {
  const id = await boundIntent("recorded-id");
  const mock = monei()
    .get(`${payments}/recorded-id`)
    .reply(200, payment("recorded-id", "SUCCEEDED"));
  expect(await process(id, { paymentId: "other-payment" })).toMatchObject({
    result: "CHARGE_SUCCESS",
    pspReference: "recorded-id",
  });
  expect(mock.isDone()).toBe(true);
});

it("keeps process pending when fetching a previously bound payment fails", async () => {
  watchLogs();
  const id = await boundIntent("fetch-failed");
  const mock = monei().get(`${payments}/fetch-failed`).reply(500);
  expect(await process(id)).toEqual(pending);
  expect(mock.isDone()).toBe(true);
});

it("keeps process pending while the intent is young and unbound", async () => {
  const id = globalId("TransactionItem");
  await intent(id);
  expect(await process(id)).toEqual(pending);
});

it("fails process after two minutes when the payment has never been bound", async () => {
  const id = globalId("TransactionItem");
  await intent(id);
  await table.getDocumentClient().send(
    new UpdateCommand({
      TableName: table.getName(),
      Key: { PK: getInstallationPartition(installationId), SK: `TRANSACTION#${id}` },
      UpdateExpression: "SET createdAt = :createdAt",
      ExpressionAttributeValues: { ":createdAt": Date.now() - 121_000 },
    }),
  );
  expect(await process(id)).toMatchObject({ result: "CHARGE_FAILURE" });
});

it("offers no methods for an unmapped channel", async () => {
  expect(await gateway("EUR", "unmapped-channel")).toEqual({ data: { methods: [] } });
});

it("offers no methods for a zero-decimal currency even with a mapped config", async () => {
  expect(await gateway("JPY")).toEqual({ data: { methods: [], livemode: false } });
});

it("refuses direct initialization of a method the merchant disabled", async () => {
  const requests = watchRequests();
  const event = initEvent(checkout().event, { flow: "hosted", method: "paypal", returnUrl });
  expect(await initialize(event)).toEqual({ result: "CHARGE_FAILURE", message: unavailable });
  expect(requests).toEqual([]);
});

it("withholds the previous installation's config after Saleor registers a different app ID", async () => {
  const newAppId = "reinstalled-app";
  const requests = watchRequests();
  await register(newAppId);

  try {
    const recipient = { id: newAppId };
    expect(
      await post("payment-gateway-initialize-session", {
        sourceObject: { channel },
        recipient,
      }),
    ).toEqual({ data: { methods: [] } });
    expect(await post("transaction-initialize-session", { ...initEvent(), recipient })).toEqual({
      result: "CHARGE_FAILURE",
      message: unavailable,
    });
    expect(requests).toEqual([]);
  } finally {
    await register(appId);
    await createInstallations(table).confirm(installationId, { appId });
  }
});

it("keeps buyer details and credentials out of logs on successful and empty 500 responses", async () => {
  const logs = watchLogs();
  const mock = monei()
    .post(payments)
    .reply(200, payment("paid-safely", "SUCCEEDED"))
    .post(payments)
    .reply(500);
  expect(await initialize()).toMatchObject({ result: "CHARGE_SUCCESS" });
  expect(await initialize()).toEqual(pending);
  expect(mock.isDone()).toBe(true);
  expect(logs).toHaveBeenCalledOnce();
  expect(JSON.stringify(logs.mock.calls)).not.toContain(key);
  expect(JSON.stringify(logs.mock.calls)).not.toContain(email);
});

it("blocks a new payment when MONEI cannot read an older checkout attempt", async () => {
  watchLogs();
  const source = checkout();
  await boundIntent("older-outage", source.uuid);
  const older = monei().get(`${payments}/older-outage`).reply(500);
  const requests = watchRequests();
  expect(await initialize(initEvent(source.event))).toEqual({
    result: "CHARGE_FAILURE",
    message: "A payment for this checkout is in progress or cannot be verified.",
  });
  expect(older.isDone()).toBe(true);
  expect(requests).toEqual([]);
});

it("keeps a fully refunded session charge successful when Saleor shows only the refund", async () => {
  const paymentId = "fully-refunded-session";
  const id = await boundIntent(paymentId);
  const fetch = monei()
    .get(`${payments}/${paymentId}`)
    .reply(200, payment(paymentId, "REFUNDED"));
  expect(await post("transaction-process-session", {
    action: { actionType: "CHARGE" },
    transaction: { id, chargedAmount: { amount: 0 }, refundedAmount: { amount: 18 } },
  })).toMatchObject({ result: "CHARGE_SUCCESS", pspReference: paymentId, actions: [] });
  expect(fetch.isDone()).toBe(true);
});

it.each([
  ["SUCCEEDED", "This checkout is already paid."],
  ["PENDING_PROCESSING", "A payment for this checkout is in progress."],
])("blocks a new payment when the cancel answer is %s", async (status, message) => {
  const source = checkout();
  const id = `older-cancel-${status}`;
  await boundIntent(id, source.uuid);
  const older = monei()
    .get(`${payments}/${id}`)
    .reply(200, pendingPayment(id))
    .post(`${payments}/${id}/cancel`)
    .reply(200, payment(id, status));
  const requests = watchRequests();
  expect(await initialize(initEvent(source.event))).toEqual({ result: "CHARGE_FAILURE", message });
  expect(older.isDone()).toBe(true);
  expect(requests).toEqual([]);
});

it("keeps an unverifiable attempt indexed and blocks a new checkout payment", async () => {
  const logs = watchLogs();
  const source = checkout();
  await boundIntent("replaced-account", source.uuid, "original-account");
  const requests = watchRequests();
  expect(await initialize(initEvent(source.event))).toEqual({
    result: "CHARGE_FAILURE",
    message: "A payment for this checkout is in progress or cannot be verified.",
  });
  expect(requests).toEqual([]);
  expect(await transactions.listCheckoutPayments(installationId, source.uuid)).toEqual([
    "replaced-account",
  ]);
  expect(logs).toHaveBeenCalledWith(
    expect.stringMatching(/"level":"critical".*"event":"payment_credentials_unavailable"/),
  );
});

it("logs an unhandled payment storage failure without logging the raw error", async () => {
  const event = initEvent();
  const logs = watchLogs();
  const client = table.getDocumentClient();
  const send = client.send.bind(client);
  vi.spyOn(client, "send").mockImplementation((command) => {
    if (command instanceof PutCommand) return Promise.reject(new Error(email + key));
    return send(command);
  });
  expect((await webhook("transaction-initialize-session", event)).status).toBe(500);
  expect(logs).toHaveBeenCalledExactlyOnceWith(
    '{"level":"critical","event":"request_failed","error":{"name":"Error"}}',
  );
});
