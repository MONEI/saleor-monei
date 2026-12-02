import { createHmac, randomUUID } from "node:crypto";
import { TransactionCanceledException } from "@aws-sdk/client-dynamodb";
import { TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import nock from "nock";
import { beforeAll, expect, it, vi } from "vitest";
import { createSecrets } from "../../src/crypto/secrets.ts";
import { createChannels } from "../../src/db/channels.ts";
import { createConfigs } from "../../src/db/configs.ts";
import { createInstallations, getInstallationId } from "../../src/db/installations.ts";
import { createTransactions } from "../../src/db/transactions.ts";
import { createSaleorApp } from "../../src/saleor/app.ts";
import { callbackKey, signCallback } from "../support/moneiCallback.ts";
import { appId, env, saleorApiUrl, shop, useWebhookServer } from "./webhookServer.ts";

const { table, request, register, webhook } = useWebhookServer();
const configs = createConfigs(table);
const transactions = createTransactions(table);
const installationId = getInstallationId(saleorApiUrl);
const configId = "callback-config";
const deletedConfigId = "deleted-config";
const accountId = "callback-account";
const api = "https://api.monei.com";

beforeAll(async () => {
  const key = await createSecrets(env).encrypt(callbackKey);
  for (const id of [configId, deletedConfigId]) {
    await configs.create(installationId, id, {
      name: "Payments",
      mode: "test",
      credentials: { test: { accountId, key } },
      methods: ["card"],
      orderIdPrefix: "",
    });
  }
  await configs.softDelete(
    installationId,
    deletedConfigId,
    createInstallations(table).buildWriteCheck(installationId, { appId }),
  );
});

async function intent(config = configId) {
  const saleorTransactionId = randomUUID();
  await transactions.createIntent(installationId, saleorTransactionId, {
    configId: config,
    mode: "test",
    accountId,
    actionType: "CHARGE",
    orderId: "order",
    amount: 1800,
  });
  return saleorTransactionId;
}

async function boundPayment(paymentId: string, config = configId) {
  const saleorTransactionId = await intent(config);
  await transactions.bindPayment(installationId, {
    configId: config,
    moneiPaymentId: paymentId,
    saleorTransactionId,
  });
  return saleorTransactionId;
}

function callback(id: string, { signed = false, config = configId, bodyFields = {} } = {}) {
  const body = JSON.stringify({ id, ...bodyFields });
  return request(`/api/callbacks/monei/${installationId}/${config}`, {
    method: "POST",
    headers: signed ? { "MONEI-Signature": signCallback(body) } : {},
    body,
  });
}

function moneiPayment(id: string, status = "SUCCEEDED", fields = {}) {
  return nock(api, { reqheaders: { authorization: callbackKey } })
    .get(`/v1/payments/${id}`)
    .reply(200, {
      id,
      status,
      amount: 1800,
      currency: "EUR",
      livemode: false,
      accountId,
      ...fields,
    });
}

function saleor() {
  return nock(shop, { reqheaders: { authorization: "Bearer test-installation" } });
}

function report(
  variables: object,
  {
    code = 200,
    alreadyProcessed = false,
    errors = [],
  }: {
    code?: number;
    alreadyProcessed?: boolean;
    errors?: { code: string }[];
  } = {},
) {
  return saleor()
    .post("/graphql/", (body) => {
      expect(body.query).toContain("mutation ReportTransactionEvent");
      expect(body.variables).toMatchObject(variables);
      return true;
    })
    .reply(code, { data: { transactionEventReport: { alreadyProcessed, errors } } });
}

function chargeTotals(id: string, amount: number, refunded = 0) {
  return saleor()
    .post("/graphql/", (body) => {
      expect(body.query).toMatch(/transaction\(id: \$id\)\s*\{\s*chargedAmount\s*\{\s*amount/);
      expect(body.query).toContain("refundedAmount");
      expect(body.variables).toEqual({ id });
      return true;
    })
    .reply(200, {
      data: { transaction: { chargedAmount: { amount }, refundedAmount: { amount: refunded } } },
    });
}

function watchErrors() {
  return vi.spyOn(console, "error").mockImplementation(() => {});
}

function watchInfo() {
  return vi.spyOn(console, "info").mockImplementation(() => {});
}

it("refuses an unsigned unrecorded payment without fetching from MONEI", async () => {
  watchErrors();
  const fetch = moneiPayment("unknown");
  expect((await callback("unknown")).status).toBe(401);
  expect(fetch.isDone()).toBe(false);
});

it("settles an unsigned recorded payment through the original mode after a mode switch", async () => {
  const logs = watchInfo();
  const id = await boundPayment("old-payment");
  const key = await createSecrets(env).encrypt("pk" + "_live_callback_fixture");
  await configs.update(installationId, configId, {
    mode: "live",
    credentials: { live: { accountId: "live-account", key } },
  });
  try {
    const fetch = moneiPayment("old-payment");
    const saleor = report({ id, type: "CHARGE_SUCCESS", amount: 18, pspReference: "old-payment" });
    expect((await callback("old-payment")).status).toBe(204);
    expect(fetch.isDone()).toBe(true);
    expect(saleor.isDone()).toBe(true);
    expect(logs).toHaveBeenCalledWith(expect.stringContaining('"signature":"unsigned"'));
  } finally {
    await configs.update(installationId, configId, { mode: "test" });
  }
});

it("reports the fetched failure when the unsigned body claims the payment succeeded", async () => {
  watchInfo();
  const id = await boundPayment("forged");
  const fetch = moneiPayment("forged", "FAILED", { statusMessage: "Card declined" });
  const saleor = report({ id, type: "CHARGE_FAILURE", message: "Card declined" });
  expect((await callback("forged", { bodyFields: { status: "SUCCEEDED" } })).status).toBe(204);
  expect(fetch.isDone()).toBe(true);
  expect(saleor.isDone()).toBe(true);
});

it("indexes a signed payment for the checkout when its callback binds before init", async () => {
  const logs = watchInfo();
  const sourceUuid = randomUUID();
  const id = Buffer.from(`TransactionItem:${randomUUID()}`).toString("base64");
  const channel = { id: "callback-recovery", slug: "callback-recovery" };
  await createChannels(table, configs).set(installationId, channel.id, configId);
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const create = nock(api, { reqheaders: { authorization: callbackKey } })
    .post("/v1/payments")
    .reply(200, async () => {
      entered.resolve();
      await resume.promise;
      return { id: "orphaned", status: "SUCCEEDED", amount: 1800, currency: "EUR" };
    });
  const fetch = moneiPayment("orphaned", "SUCCEEDED", {
    metadata: { installationId, configId, saleorTransactionId: id },
  });
  const saleor = report({ id, type: "CHARGE_SUCCESS", pspReference: "orphaned" });
  const init = webhook("transaction-initialize-session", {
    action: { actionType: "CHARGE", currency: "EUR", amount: 18 },
    data: { method: "card", flow: "hosted", returnUrl: "https://shop.example.test/return" },
    sourceObject: {
      __typename: "Checkout",
      id: Buffer.from(`Checkout:${sourceUuid}`).toString("base64"),
      channel,
    },
    transaction: { id, chargedAmount: { amount: 0 } },
  });
  try {
    await Promise.race([
      entered.promise,
      init.then(() => {
        throw new Error("Initialization did not reach MONEI payment creation");
      }),
    ]);
    expect((await callback("orphaned", { signed: true })).status).toBe(204);
    expect(await transactions.listCheckoutPayments(installationId, sourceUuid)).toEqual([
      "orphaned",
    ]);
  } finally {
    resume.resolve();
    await init;
  }
  expect(await (await init).json()).toMatchObject({ result: "CHARGE_SUCCESS" });
  expect(create.isDone()).toBe(true);
  expect(fetch.isDone()).toBe(true);
  expect(saleor.isDone()).toBe(true);
  expect(await transactions.getIntent(installationId, id)).toMatchObject({
    moneiPaymentId: "orphaned",
  });
  expect(await transactions.getPayment(installationId, "orphaned")).toBe(id);
  expect(logs).toHaveBeenCalledWith(expect.stringContaining('"signature":"verified"'));
});

it("retries a signed callback after contention on the checkout payment index", async () => {
  watchErrors();
  const sourceUuid = randomUUID();
  const id = randomUUID();
  const paymentId = "contended-binding";
  await transactions.createIntent(installationId, id, {
    configId,
    mode: "test",
    accountId,
    actionType: "CHARGE",
    orderId: "order",
    amount: 1800,
    sourceUuid,
  });
  const client = table.getDocumentClient();
  const send = client.send.bind(client);
  const conflict = vi.spyOn(client, "send").mockImplementation((command) => {
    if (command instanceof TransactWriteCommand) {
      return Promise.reject(new TransactionCanceledException({
        $metadata: {},
        message: "Transaction cancelled",
        CancellationReasons: [{ Code: "None" }, { Code: "None" }, { Code: "TransactionConflict" }],
      }));
    }
    return send(command);
  });
  const metadata = { installationId, configId, saleorTransactionId: id };
  const firstFetch = moneiPayment(paymentId, "SUCCEEDED", { metadata });
  const saleorReport = report({ id, type: "CHARGE_SUCCESS", amount: 18, pspReference: paymentId });
  expect((await callback(paymentId, { signed: true })).status).toBe(502);
  expect(firstFetch.isDone()).toBe(true);
  expect(saleorReport.isDone()).toBe(false);
  expect(await transactions.getPayment(installationId, paymentId)).toBeUndefined();

  conflict.mockRestore();
  const retryFetch = moneiPayment(paymentId, "SUCCEEDED", { metadata });
  expect((await callback(paymentId, { signed: true })).status).toBe(204);
  expect(retryFetch.isDone()).toBe(true);
  expect(saleorReport.isDone()).toBe(true);
  expect(await transactions.getPayment(installationId, paymentId)).toBe(id);
  expect(await transactions.listCheckoutPayments(installationId, sourceUuid)).toEqual([paymentId]);
});

it.each([
  ["installation", { installationId: "different-installation" }],
  ["config", { configId: "different-config" }],
])("ignores signed payment metadata for another %s", async (_field, mismatch) => {
  const logs = watchErrors();
  const id = await intent();
  const fetch = moneiPayment("foreign-payment", "SUCCEEDED", {
    metadata: { installationId, configId, saleorTransactionId: id, ...mismatch },
  });
  expect((await callback("foreign-payment", { signed: true })).status).toBe(204);
  expect(fetch.isDone()).toBe(true);
  expect(await transactions.getPayment(installationId, "foreign-payment")).toBeUndefined();
  expect(logs).toHaveBeenCalledWith(expect.stringContaining('"level":"critical"'));
});

it("acknowledges a signed payment without a matching intent", async () => {
  const logs = watchErrors();
  const fetch = moneiPayment("missing-intent", "SUCCEEDED", {
    metadata: { installationId, configId, saleorTransactionId: "missing" },
  });
  expect((await callback("missing-intent", { signed: true })).status).toBe(204);
  expect(fetch.isDone()).toBe(true);
  expect(logs).toHaveBeenCalledWith(expect.stringContaining('"event":"callback_intent_missing"'));
});

it("acknowledges an unknown config without fetching the payment", async () => {
  const logs = watchErrors();
  const fetch = moneiPayment("unknown-config");
  expect((await callback("unknown-config", { signed: true, config: "missing" })).status).toBe(204);
  expect(fetch.isDone()).toBe(false);
  expect(logs).toHaveBeenCalledWith(expect.stringContaining('"event":"callback_unknown_config"'));
});

it("acknowledges a report for a transaction Saleor no longer has", async () => {
  const logs = watchErrors();
  const id = await boundPayment("gone");
  const fetch = moneiPayment("gone");
  const saleor = report({ id, type: "CHARGE_SUCCESS" }, { errors: [{ code: "NOT_FOUND" }] });
  expect((await callback("gone")).status).toBe(204);
  expect(fetch.isDone()).toBe(true);
  expect(saleor.isDone()).toBe(true);
  expect(logs).toHaveBeenCalledWith(expect.stringContaining('"event":"callback_transaction_gone"'));
});

it("reports a charge failure when a full refund precedes Saleor's first charge report", async () => {
  watchInfo();
  const id = await boundPayment("refunded-first");
  const fetch = moneiPayment("refunded-first", "REFUNDED");
  const charge = chargeTotals(id, 0);
  const saleor = report({ id, type: "CHARGE_FAILURE", pspReference: "refunded-first" });
  expect((await callback("refunded-first")).status).toBe(204);
  expect(fetch.isDone()).toBe(true);
  expect(charge.isDone()).toBe(true);
  expect(saleor.isDone()).toBe(true);
});

it.each(["REFUNDED", "PARTIALLY_REFUNDED"])(
  "leaves an existing Saleor charge alone when MONEI is %s",
  async (status) => {
    watchInfo();
    const id = await boundPayment(status);
    const fetch = moneiPayment(status, status);
    const charge = chargeTotals(id, 18);
    expect((await callback(status)).status).toBe(204);
    expect(fetch.isDone()).toBe(true);
    expect(charge.isDone()).toBe(true);
  },
);

it("asks MONEI to retry when Saleor returns HTTP 500 for the report", async () => {
  const logs = watchErrors();
  const id = await boundPayment("report-failed");
  const fetch = moneiPayment("report-failed");
  const saleor = report({ id, type: "CHARGE_SUCCESS" }, { code: 500 });
  expect((await callback("report-failed")).status).toBe(502);
  expect(logs).toHaveBeenCalledWith(
    expect.stringMatching(/"level":"critical".*"event":"callback_failed"/),
  );
  expect(fetch.isDone()).toBe(true);
  expect(saleor.isDone()).toBe(true);
});

it("settles a payment made with a soft-deleted config", async () => {
  watchInfo();
  const id = await boundPayment("deleted", deletedConfigId);
  const fetch = moneiPayment("deleted");
  const saleor = report({ id, type: "CHARGE_SUCCESS" });
  expect((await callback("deleted", { config: deletedConfigId })).status).toBe(204);
  expect(fetch.isDone()).toBe(true);
  expect(saleor.isDone()).toBe(true);
});

it("asks MONEI to retry when the payment fetch returns HTTP 500", async () => {
  watchErrors();
  await boundPayment("fetch-failed");
  const fetch = nock(api).get("/v1/payments/fetch-failed").reply(500);
  expect((await callback("fetch-failed")).status).toBe(502);
  expect(fetch.isDone()).toBe(true);
});

it("retries a paid callback while a known installation is missing its app token", async () => {
  const logs = watchErrors();
  watchInfo();
  const id = await boundPayment("paid-without-app");
  await createSaleorApp(table).apl.delete(saleorApiUrl);
  const saleor = report({ id, type: "CHARGE_SUCCESS" });
  try {
    const fetch = moneiPayment("paid-without-app");
    expect((await callback("paid-without-app")).status).toBe(502);
    expect(fetch.isDone()).toBe(true);
    expect(saleor.isDone()).toBe(false);
    expect(logs).toHaveBeenCalledWith(
      expect.stringMatching(/"level":"critical".*"event":"callback_app_token_missing"/),
    );
  } finally {
    await register();
  }

  const retried = moneiPayment("paid-without-app");
  expect((await callback("paid-without-app")).status).toBe(204);
  expect(retried.isDone() && saleor.isDone()).toBe(true);
});

it("retries a paid callback when registration has changed the installation before the APL", async () => {
  const logs = watchErrors();
  watchInfo();
  const id = await boundPayment("paid-during-registration");
  const newAppId = "reregistering-app";
  const installations = createInstallations(table);
  await installations.register(saleorApiUrl, newAppId);
  try {
    const fetch = moneiPayment("paid-during-registration");
    const saleor = report({ id, type: "CHARGE_SUCCESS" });
    expect((await callback("paid-during-registration")).status).toBe(502);
    expect(fetch.isDone()).toBe(true);
    expect(saleor.isDone()).toBe(false);
    expect(logs).toHaveBeenCalledWith(
      expect.stringContaining('"event":"callback_registration_changed"'),
    );

    await register(newAppId);
    const retried = moneiPayment("paid-during-registration");
    expect((await callback("paid-during-registration")).status).toBe(204);
    expect(retried.isDone() && saleor.isDone()).toBe(true);
  } finally {
    await register();
    await installations.confirm(installationId, { appId });
  }
});

it("leaves a fully refunded Saleor charge alone when the remaining charge is zero", async () => {
  watchInfo();
  const id = await boundPayment("refunded-in-saleor");
  moneiPayment("refunded-in-saleor", "REFUNDED");
  const totals = chargeTotals(id, 0, 18);
  const wrongReport = saleor().post("/graphql/").reply(200, {});
  expect((await callback("refunded-in-saleor")).status).toBe(204);
  expect(totals.isDone()).toBe(true);
  expect(wrongReport.isDone()).toBe(false);
});

it("does not fetch an indexed payment through a different callback configuration", async () => {
  const logs = watchErrors();
  await boundPayment("wrong-binding");
  const fetch = moneiPayment("wrong-binding");
  expect((await callback("wrong-binding", { config: deletedConfigId })).status).toBe(204);
  expect(fetch.isDone()).toBe(false);
  expect(logs).toHaveBeenCalledWith(
    expect.stringContaining('"event":"callback_payment_binding_mismatch"'),
  );
});

it("ignores a fetched payment from another MONEI account", async () => {
  const logs = watchErrors();
  const id = await boundPayment("wrong-account");
  const fetch = moneiPayment("wrong-account", "SUCCEEDED", { accountId: "other-account" });
  const wrongReport = report({ id });
  expect((await callback("wrong-account")).status).toBe(204);
  expect(fetch.isDone()).toBe(true);
  expect(wrongReport.isDone()).toBe(false);
  expect(logs).toHaveBeenCalledWith(
    expect.stringContaining('"event":"callback_payment_account_mismatch"'),
  );
});

it("finds an unbound payment in the second verified mode after a 404 in the first", async () => {
  watchInfo();
  const dualConfigId = "dual-mode-config";
  const id = await intent(dualConfigId);
  const liveKey = "mk" + "_live_callback_fixture";
  const signingSecret = "mk" + "sec_shared_signature_fixture";
  const { encrypt } = createSecrets(env);
  const secret = await encrypt(signingSecret);
  await configs.create(installationId, dualConfigId, {
    name: "Dual mode",
    mode: "live",
    credentials: {
      test: { accountId, key: await encrypt(callbackKey), secret },
      live: { accountId: "live-account", key: await encrypt(liveKey), secret },
    },
    methods: ["card"],
    orderIdPrefix: "",
  });

  const first = nock(api, { reqheaders: { authorization: liveKey } })
    .get("/v1/payments/second-mode")
    .reply(404);
  const second = moneiPayment("second-mode", "SUCCEEDED", {
    metadata: { installationId, configId: dualConfigId, saleorTransactionId: id },
  });
  const settled = report({ id, type: "CHARGE_SUCCESS" });
  const body = JSON.stringify({ id: "second-mode" });
  const timestamp = "1700000000";
  const digest = createHmac("sha256", signingSecret).update(`${timestamp}.${body}`).digest("hex");
  const response = await request(`/api/callbacks/monei/${installationId}/${dualConfigId}`, {
    method: "POST",
    headers: { "MONEI-Signature": `t=${timestamp},v1=invalid,v2=${digest}` },
    body,
  });
  expect(response.status).toBe(204);
  expect(first.isDone() && second.isDone() && settled.isDone()).toBe(true);
});

it("acknowledges a malformed MONEI payment and logs it as critical", async () => {
  const logs = watchErrors();
  const id = await boundPayment("invalid-fetch");
  const fetch = moneiPayment("invalid-fetch", "SUCCEEDED", { amount: "invalid" });
  const wrongReport = report({ id });
  expect((await callback("invalid-fetch")).status).toBe(204);
  expect(fetch.isDone()).toBe(true);
  expect(wrongReport.isDone()).toBe(false);
  expect(logs).toHaveBeenCalledWith(
    expect.stringMatching(/"level":"critical".*"event":"callback_payment_response_invalid"/),
  );
});
